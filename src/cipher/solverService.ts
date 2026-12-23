import { createHash } from "node:crypto";
import { getFromPrepared, preprocessPlayer } from "yt-dlp-ejs/src/yt/solver/solvers.ts";
import { BoundedCache } from "../cache/bounded.ts";
import { defaultFetch, type FetchLike } from "../fetch.ts";
import { ResolverError } from "../types.ts";
import { ScriptDiskCache } from "./scriptStore.ts";

const YOUTUBE_ORIGIN = "https://www.youtube.com";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const SCRIPT_URL_PATTERN = /"jsUrl"\s*:\s*"([^"]+)"/;
const TIMESTAMP_PATTERN = /(?:signatureTimestamp|sts)\s*[:=]\s*(\d{5,})/;
const DEFAULT_SCRIPT_TTL_MS = 12 * 60 * 60 * 1000;

export type SolverFunction = (input: string) => string;

export interface SolverEntry {
  playerUrl: string;
  sts: string;
  sig: SolverFunction | null;
  n: SolverFunction | null;
}

interface PreparedFunctions {
  sig?: SolverFunction | null;
  n?: SolverFunction | null;
}

export interface SolverServiceOptions {
  store?: ScriptDiskCache;
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  preprocess?: (source: string) => string;
  extract?: (prepared: string) => PreparedFunctions;
  now?: () => number;
  timeoutMs?: number;
  defaultTtlMs?: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function normalizePlayerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("/")) return `${YOUTUBE_ORIGIN}${trimmed}`;
  return `${YOUTUBE_ORIGIN}/s/player/${trimmed}/player_ias.vflset/en_US/base.js`;
}

function urlFingerprint(url: string): string {
  return createHash("sha256").update(url).digest("hex");
}

/** Resolves player scripts into reusable signature/time challenge solvers. */
export class SolverService {
  private readonly store: ScriptDiskCache;
  private readonly fetcher: FetchLike;
  private readonly preprocess: (source: string) => string;
  private readonly extract: (prepared: string) => PreparedFunctions;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly defaultTtlMs: number;
  private readonly solverCache: BoundedCache<SolverEntry>;
  private readonly preparedCache: BoundedCache<string>;
  private readonly stsCache: BoundedCache<string>;
  private readonly pending = new Map<string, Promise<SolverEntry>>();
  private defaultScript: { url: string; expiresAt: number } | null = null;
  private defaultScriptPending: Promise<string> | null = null;

  constructor(options: SolverServiceOptions = {}) {
    const env = options.env ?? process.env;
    this.store = options.store ?? new ScriptDiskCache({ env });
    this.fetcher = options.fetch ?? defaultFetch;
    this.preprocess = options.preprocess ?? preprocessPlayer;
    this.extract = options.extract ?? (getFromPrepared as unknown as (prepared: string) => PreparedFunctions);
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_SCRIPT_TTL_MS;
    this.solverCache = new BoundedCache<SolverEntry>(
      "solver",
      positiveInt(env.SOLVER_CACHE_SIZE, 50),
      { now: this.now },
    );
    this.preparedCache = new BoundedCache<string>(
      "preprocessed",
      positiveInt(env.PREPROCESSED_CACHE_SIZE, 150),
      { now: this.now },
    );
    this.stsCache = new BoundedCache<string>(
      "sts",
      positiveInt(env.STS_CACHE_SIZE, 150),
      { now: this.now },
    );
  }

  async initialize(): Promise<void> {
    await this.store.initialize();
  }

  stats() {
    return {
      solver: this.solverCache.size,
      preprocessed: this.preparedCache.size,
      sts: this.stsCache.size,
    };
  }

  async getDefaultPlayerUrl(): Promise<string> {
    const now = this.now();
    if (this.defaultScript && now < this.defaultScript.expiresAt) {
      return this.defaultScript.url;
    }
    if (this.defaultScriptPending) return this.defaultScriptPending;

    let task: Promise<string>;
    task = (async () => {
      const response = await this.fetcher(`${YOUTUBE_ORIGIN}/embed/`, {
        headers: { "User-Agent": BROWSER_USER_AGENT },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new ResolverError(
          `YouTube embed fetch returned HTTP ${response.status}`,
          502,
          "suspicious",
        );
      }
      const html = await response.text();
      const match = SCRIPT_URL_PATTERN.exec(html);
      if (!match?.[1]) {
        throw new ResolverError("Failed to find player jsUrl in embed HTML", 502, "suspicious");
      }
      const url = normalizePlayerUrl(match[1]);
      this.defaultScript = { url, expiresAt: now + this.defaultTtlMs };
      return url;
    })().finally(() => {
      if (this.defaultScriptPending === task) this.defaultScriptPending = null;
    });
    this.defaultScriptPending = task;
    return task;
  }

  async getPlayerSolver(rawPlayerUrl?: string): Promise<SolverEntry> {
    const playerUrl = rawPlayerUrl
      ? normalizePlayerUrl(rawPlayerUrl)
      : await this.getDefaultPlayerUrl();
    const key = urlFingerprint(playerUrl);

    const cached = this.solverCache.get(key);
    if (cached) return cached;

    const active = this.pending.get(key);
    if (active) return active;

    let task: Promise<SolverEntry>;
    task = this.loadSolver(playerUrl, key).finally(() => {
      if (this.pending.get(key) === task) this.pending.delete(key);
    });
    this.pending.set(key, task);
    return task;
  }

  async decryptSignature(opts: {
    playerUrl: string;
    encryptedSignature?: string;
    nParam?: string;
  }): Promise<{ decryptedSignature: string | null; decryptedN: string | null }> {
    const solver = await this.getPlayerSolver(opts.playerUrl);

    let decryptedSignature: string | null = null;
    if (opts.encryptedSignature) {
      if (!solver.sig) {
        throw new ResolverError(
          "yt-dlp/ejs could not extract sig solver from player script",
          500,
          "fault",
        );
      }
      decryptedSignature = solver.sig(opts.encryptedSignature);
    }

    let decryptedN: string | null = null;
    if (opts.nParam) {
      if (!solver.n) {
        throw new ResolverError(
          "yt-dlp/ejs could not extract n-challenge solver from player script",
          500,
          "fault",
        );
      }
      decryptedN = solver.n(opts.nParam);
    }

    return { decryptedSignature, decryptedN };
  }

  async resolvePlaybackUrl(opts: {
    streamUrl: string;
    playerUrl?: string;
    encryptedSignature?: string;
    signatureKey?: string;
    nParam?: string;
  }): Promise<string> {
    const url = new URL(opts.streamUrl);
    const nInput = opts.nParam ?? url.searchParams.get("n") ?? undefined;
    if (!opts.encryptedSignature && !nInput) return url.toString();

    const solver = await this.getPlayerSolver(opts.playerUrl);

    if (opts.encryptedSignature) {
      if (!solver.sig) {
        throw new ResolverError("yt-dlp/ejs could not extract sig solver", 500, "fault");
      }
      const signatureKey = opts.signatureKey?.trim() || "sig";
      url.searchParams.set(signatureKey, solver.sig(opts.encryptedSignature));
    }

    if (nInput && solver.n) {
      url.searchParams.set("n", solver.n(nInput));
    }

    return url.toString();
  }

  private async loadSolver(playerUrl: string, key: string): Promise<SolverEntry> {
    let sts = this.stsCache.get(key) ?? (await this.store.read("sts", key));
    let prepared = this.preparedCache.get(key) ?? (await this.store.read("preprocessed", key));

    if (!sts || !prepared) {
      const source = await this.loadPlayerScript(playerUrl, key);
      if (!sts) {
        sts = TIMESTAMP_PATTERN.exec(source)?.[1] ?? null;
        if (!sts) {
          throw new ResolverError(
            `Failed to extract signatureTimestamp from ${playerUrl}`,
            502,
            "suspicious",
          );
        }
        void this.store.write("sts", key, sts);
      }
      if (!prepared) {
        prepared = this.preprocess(source);
        void this.store.write("preprocessed", key, prepared);
      }
    }

    this.stsCache.set(key, sts);
    this.preparedCache.set(key, prepared);
    const functions = this.extract(prepared);
    const entry: SolverEntry = {
      playerUrl,
      sts,
      sig: functions.sig ?? null,
      n: functions.n ?? null,
    };
    this.solverCache.set(key, entry);
    return entry;
  }

  private async loadPlayerScript(playerUrl: string, key: string): Promise<string> {
    const cached = await this.store.read("player", key);
    if (cached) return cached;

    const response = await this.fetcher(playerUrl, {
      headers: { "User-Agent": BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ResolverError(
        `Failed to fetch YouTube player script (${response.status})`,
        502,
        "suspicious",
      );
    }
    const source = await response.text();
    if (!source.trim() || /^\s*</.test(source)) {
      throw new ResolverError("Expected non-HTML YouTube player script", 502, "suspicious");
    }
    void this.store.write("player", key, source);
    return source;
  }
}
