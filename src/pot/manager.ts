import { defaultFetch, type FetchLike } from "../fetch.ts";
import { errMsg, log } from "../log.ts";
import { isSessionBound, mintColdStartToken } from "./binding.ts";
import { TokenCache, type TokenBundle } from "./cache.ts";
import {
  fetchVisitorData,
  VISITOR_VALIDITY_MS,
} from "./challenge.ts";
import {
  createBotGuardMinter,
  prepareBotGuardRuntime,
  type ActiveMinter,
  type BotGuardHandle,
} from "./minter.ts";

const VISITOR_REUSE_MS = 35 * 60 * 1000;
const BOUND_REUSE_MS = 5 * 60 * 1000;
const REMOTE_TIMEOUT_MS = 10_000;

export interface PoTokenRequest {
  visitorData?: string;
  videoId?: string;
  client?: string;
  contentBinding?: string;
  refresh?: boolean;
}

export type PoTokenBundle = TokenBundle;

export interface PoTokenServiceOptions {
  fetch?: FetchLike;
  now?: () => number;
  env?: Record<string, string | undefined>;
  createMinter?: (visitorData: string) => Promise<ActiveMinter>;
  prepareRuntime?: () => void;
}

export function cacheKey(req: PoTokenRequest): string {
  const scope = req.contentBinding
    ? `bound:${req.contentBinding}`
    : !req.videoId
      ? "-"
      : isSessionBound(req.client)
        ? "session"
        : req.videoId;
  return `${req.visitorData ?? ""}|${scope}`;
}

export function reuseWindowMs(req: PoTokenRequest): number {
  const bound = Boolean(req.contentBinding || (req.videoId && !isSessionBound(req.client)));
  return bound ? BOUND_REUSE_MS : VISITOR_REUSE_MS;
}

function cacheLimit(env: Record<string, string | undefined>): number {
  const parsed = Number.parseInt(env.POT_CACHE_SIZE ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 200;
}

function closeBotguard(handle: BotGuardHandle): void {
  try {
    void Promise.resolve(handle.shutdown()).catch(() => {});
  } catch {
    // Shutdown is best effort.
  }
}

function retireMinter(minter: ActiveMinter | null): void {
  if (!minter || minter.retired) return;
  minter.retired = true;
  if (minter.activeMints === 0) closeBotguard(minter.botguard);
}

/** Owns token caching, local BotGuard minting, optional remote delegation, and minter lifecycle. */
export class PoTokenService {
  private readonly fetcher: FetchLike;
  private readonly now: () => number;
  private readonly env: Record<string, string | undefined>;
  private readonly buildMinter: (visitorData: string) => Promise<ActiveMinter>;
  private readonly prepareRuntime: () => void;
  private readonly tokens: TokenCache;
  private readonly inFlight = new Map<string, Promise<PoTokenBundle | null>>();
  private activeMinter: ActiveMinter | null = null;
  private creatingMinter: Promise<ActiveMinter> | null = null;
  private cachedVisitor: { value: string; expiresAt: number } | null = null;
  private cachedRemoteVisitor: { value: string; token: string; expiresAt: number } | null = null;

  constructor(options: PoTokenServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.fetcher = options.fetch ?? defaultFetch;
    this.prepareRuntime = options.prepareRuntime ?? prepareBotGuardRuntime;
    this.tokens = new TokenCache(cacheLimit(this.env), this.now);
    this.buildMinter =
      options.createMinter ??
      ((visitorData) =>
        createBotGuardMinter(visitorData, this.fetcher, (value) => this.rememberVisitor(value)));
  }

  get cacheSize(): number {
    return this.tokens.size;
  }

  invalidateCaches(): void {
    this.tokens.clear();
    this.cachedVisitor = null;
    this.cachedRemoteVisitor = null;
  }

  invalidateMinter(): void {
    const previous = this.activeMinter;
    this.activeMinter = null;
    this.creatingMinter = null;
    this.tokens.clear();
    this.cachedRemoteVisitor = null;
    retireMinter(previous);
  }

  status() {
    const active = this.activeMinter;
    return {
      hasMinter: Boolean(active && this.now() < active.expiresAt),
      source: active?.source ?? null,
      attested: active?.attested ?? false,
      expiresAt: active?.expiresAt ?? null,
      mintCount: active?.mintCount ?? 0,
      mintThreshold: active?.mintThreshold ?? 0,
      potCacheSize: this.tokens.size,
      remote: Boolean(this.env.WEBPO_URL?.trim()),
    };
  }

  async generate(req: PoTokenRequest = {}): Promise<PoTokenBundle | null> {
    const remoteUrl = this.env.WEBPO_URL?.trim();
    const key = remoteUrl ? `remote:${cacheKey(req)}` : cacheKey(req);
    const now = this.now();

    if (!req.refresh) {
      const hit = this.tokens.get(key);
      if (hit && now - hit.generatedAt < reuseWindowMs(req) && now < hit.expiresAt) {
        return hit;
      }
      const pending = this.inFlight.get(key);
      if (pending) return pending;
    } else {
      this.tokens.remove(key);
    }

    const startedAt = now;
    let task: Promise<PoTokenBundle | null>;
    if (remoteUrl) {
      task = this.remoteMint(remoteUrl, req)
        .then((bundle) => {
          if (bundle) {
            this.tokens.put(key, bundle);
            log.debug("pot", "remote token minted", {
              client: req.client,
              binding: bundle.contentBinding ?? "visitor",
              elapsed_ms: this.now() - startedAt,
            });
          }
          return bundle;
        })
        .catch((error) => {
          log.warn("pot", "remote webpo failed", {
            client: req.client,
            error: errMsg(error),
          });
          return null;
        })
        .finally(() => {
          if (this.inFlight.get(key) === task) this.inFlight.delete(key);
        });
    } else {
      task = this.mintBundle(req)
        .then((bundle) => {
          this.tokens.put(key, bundle);
          log.debug("pot", "token minted", {
            client: req.client,
            elapsed_ms: this.now() - startedAt,
          });
          return bundle;
        })
        .catch((error) => {
          log.warn("pot", "mint failed", {
            client: req.client,
            error: errMsg(error),
          });
          return null;
        })
        .finally(() => {
          if (this.inFlight.get(key) === task) this.inFlight.delete(key);
        });
    }
    this.inFlight.set(key, task);
    return task;
  }

  private async mintBundle(req: PoTokenRequest): Promise<PoTokenBundle> {
    this.prepareRuntime();

    let visitorData = req.visitorData?.trim();
    if (!visitorData) visitorData = await this.fetchFreshVisitorData();

    const minter = await this.acquireMinter(visitorData, Boolean(req.refresh));
    minter.activeMints += 1;
    try {
      const effectiveVisitor = req.visitorData?.trim() || minter.visitorData;
      minter.mintCount += 1;
      const visitorToken = await minter.minter.mintAsWebsafeString(effectiveVisitor);

      const explicitBinding =
        req.contentBinding ??
        (!req.videoId ? undefined : isSessionBound(req.client) ? effectiveVisitor : req.videoId);

      let boundToken: string | undefined;
      if (explicitBinding) {
        minter.mintCount += 1;
        boundToken =
          explicitBinding === effectiveVisitor
            ? visitorToken
            : await minter.minter.mintAsWebsafeString(explicitBinding);
      }

      return {
        visitorData: effectiveVisitor,
        visitorDataToken: visitorToken,
        poToken: boundToken ?? visitorToken,
        ...(boundToken ? { videoIdToken: boundToken } : {}),
        ...(explicitBinding ? { contentBinding: explicitBinding } : {}),
        coldStartToken: mintColdStartToken(effectiveVisitor),
        generatedAt: this.now(),
        expiresAt: minter.expiresAt,
        source: "local-botguard",
        attested: minter.attested,
      };
    } finally {
      minter.activeMints -= 1;
      if (minter.retired && minter.activeMints === 0) {
        closeBotguard(minter.botguard);
      }
    }
  }

  private async acquireMinter(visitorData: string, refresh: boolean): Promise<ActiveMinter> {
    const now = this.now();
    if (
      !refresh &&
      this.activeMinter &&
      now < this.activeMinter.expiresAt &&
      this.activeMinter.mintCount < this.activeMinter.mintThreshold
    ) {
      return this.activeMinter;
    }
    if (!refresh && this.creatingMinter) return this.creatingMinter;

    let pending: Promise<ActiveMinter>;
    pending = this.createMinterWithRetry(visitorData)
      .then((created) => {
        const previous = this.activeMinter;
        this.activeMinter = created;
        retireMinter(previous);
        return created;
      })
      .finally(() => {
        if (this.creatingMinter === pending) this.creatingMinter = null;
      });
    this.creatingMinter = pending;
    return pending;
  }

  private async createMinterWithRetry(visitorData: string): Promise<ActiveMinter> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.buildMinter(visitorData);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt > 0 || !message.includes("PMD:Undefined")) throw error;
      }
    }
  }

  private async fetchFreshVisitorData(): Promise<string> {
    const cached = this.cachedVisitor;
    if (cached && this.now() < cached.expiresAt) return cached.value;
    const value = await fetchVisitorData(this.fetcher);
    this.rememberVisitor(value);
    return value;
  }

  private rememberVisitor(value: string): void {
    this.cachedVisitor = { value, expiresAt: this.now() + VISITOR_VALIDITY_MS };
  }

  private async remoteMint(
    endpoint: string,
    req: PoTokenRequest,
  ): Promise<PoTokenBundle | null> {
    const base = new URL(endpoint);
    const headers: Record<string, string> = {};
    const auth = this.env.WEBPO_AUTH?.trim();
    if (auth) headers.Authorization = auth;

    if (base.pathname && base.pathname !== "/" && !base.pathname.endsWith("/generate")) {
      if (req.visitorData) base.searchParams.set("visitorData", req.visitorData);
      if (req.videoId) base.searchParams.set("videoId", req.videoId);
      if (req.client) base.searchParams.set("client", req.client);
      if (req.contentBinding) base.searchParams.set("contentBinding", req.contentBinding);
      const response = await this.fetcher(base, {
        headers,
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`WEBPO endpoint returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as Record<string, unknown>;
      const visitorDataToken = String(
        data.visitorDataToken ?? data.poToken ?? data.token ?? "",
      );
      const visitorData = String(
        data.visitorData ?? data.visitor_data ?? data.contentBinding ?? "",
      );
      if (!visitorDataToken || !visitorData) return null;
      const videoIdToken =
        typeof data.videoIdToken === "string" ? data.videoIdToken : undefined;
      const now = this.now();
      return {
        visitorData,
        visitorDataToken,
        poToken: videoIdToken ?? visitorDataToken,
        ...(videoIdToken ? { videoIdToken } : {}),
        ...(req.contentBinding ? { contentBinding: req.contentBinding } : {}),
        coldStartToken: mintColdStartToken(visitorData),
        generatedAt: now,
        expiresAt: now + VISITOR_REUSE_MS,
        source: "remote",
        attested: true,
      };
    }

    const generateUrl = base.pathname.endsWith("/generate")
      ? base.toString()
      : `${base.origin}${base.pathname.replace(/\/+$/, "")}/generate`;

    const postGenerate = async (contentBinding?: string) => {
      const response = await this.fetcher(generateUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(contentBinding ? { content_binding: contentBinding } : {}),
        signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      });
      if (!response.ok) {
        const message = await response.text().catch(() => "");
        throw new Error(
          `WEBPO /generate returned HTTP ${response.status}${message ? `: ${message.slice(0, 120)}` : ""}`,
        );
      }
      const data = (await response.json()) as {
        poToken?: unknown;
        contentBinding?: unknown;
        ttl?: unknown;
        coldStartToken?: unknown;
      };
      if (typeof data.poToken !== "string" || !data.poToken) {
        throw new Error("WEBPO /generate did not return poToken");
      }
      if (typeof data.contentBinding !== "string" || !data.contentBinding) {
        throw new Error("WEBPO /generate did not return contentBinding");
      }
      const ttlSeconds = Number(data.ttl);
      return {
        poToken: data.poToken,
        contentBinding: data.contentBinding,
        ttlMs:
          Number.isFinite(ttlSeconds) && ttlSeconds > 0
            ? ttlSeconds * 1000
            : VISITOR_REUSE_MS,
        coldStartToken:
          typeof data.coldStartToken === "string" ? data.coldStartToken : undefined,
      };
    };

    const now = this.now();
    let visitorData = req.visitorData?.trim() || "";
    let visitorDataToken = "";
    let visitorExpiresAt = now + VISITOR_REUSE_MS;

    if (!visitorData) {
      if (!req.refresh && this.cachedRemoteVisitor && now < this.cachedRemoteVisitor.expiresAt) {
        visitorData = this.cachedRemoteVisitor.value;
        visitorDataToken = this.cachedRemoteVisitor.token;
        visitorExpiresAt = this.cachedRemoteVisitor.expiresAt;
      } else {
        const generated = await postGenerate();
        visitorData = generated.contentBinding;
        visitorDataToken = generated.poToken;
        visitorExpiresAt =
          now + Math.max(30_000, Math.min(generated.ttlMs, VISITOR_REUSE_MS) - 15_000);
        this.cachedRemoteVisitor = {
          value: visitorData,
          token: visitorDataToken,
          expiresAt: visitorExpiresAt,
        };
      }
    }

    const explicitBinding =
      req.contentBinding?.trim() ||
      (!req.videoId ? undefined : isSessionBound(req.client) ? visitorData : req.videoId);

    let boundToken: string | undefined;
    let expiresAt = visitorExpiresAt;
    if (explicitBinding) {
      if (explicitBinding === visitorData && visitorDataToken) {
        boundToken = visitorDataToken;
      } else {
        const generated = await postGenerate(explicitBinding);
        boundToken = generated.poToken;
        expiresAt = Math.min(expiresAt, now + Math.max(30_000, generated.ttlMs - 30_000));
      }
    }

    if (!visitorDataToken) {
      if (boundToken) {
        visitorDataToken = boundToken;
      } else {
        const generated = await postGenerate(visitorData);
        visitorDataToken = generated.poToken;
      }
    }

    return {
      visitorData,
      visitorDataToken,
      poToken: boundToken ?? visitorDataToken,
      ...(boundToken ? { videoIdToken: boundToken } : {}),
      ...(explicitBinding ? { contentBinding: explicitBinding } : {}),
      coldStartToken: mintColdStartToken(visitorData),
      generatedAt: now,
      expiresAt,
      source: "remote",
      attested: true,
    };
  }
}

const service = new PoTokenService();
let tokenDelegate: ((request: PoTokenRequest) => Promise<PoTokenBundle | null>) | undefined;

export function setPoTokenDelegate(delegate: NonNullable<typeof tokenDelegate>) {
  tokenDelegate = delegate;
}

export function potCacheStats() {
  return {
    pot: service.cacheSize,
  };
}

export function getPoTokenStatus() {
  return service.status();
}

export function invalidatePoTokenCaches() {
  service.invalidateCaches();
}

export function invalidatePoTokenMinter() {
  service.invalidateMinter();
}

export function getPoToken(
  reqOrRefresh: PoTokenRequest | boolean = {},
): Promise<PoTokenBundle | null> {
  const req = typeof reqOrRefresh === "boolean" ? { refresh: reqOrRefresh } : reqOrRefresh;
  return tokenDelegate ? tokenDelegate(req) : service.generate(req);
}
