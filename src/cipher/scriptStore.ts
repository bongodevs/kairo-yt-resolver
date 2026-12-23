import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type ScriptKind = "player" | "preprocessed" | "sts";

export interface ScriptStoreOptions {
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  maxAgeMs?: number;
  sweepIntervalMs?: number;
}

const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function cacheRoot(env: Record<string, string | undefined>): string {
  const configured = env.YT_CACHE_DIR?.trim();
  if (configured) return configured;
  const xdg = env.XDG_CACHE_HOME?.trim();
  if (xdg) return join(xdg, "kairo-yt-resolver");
  const home = env.HOME ?? env.USERPROFILE;
  if (home) return join(home, ".cache", "kairo-yt-resolver");
  return join(process.cwd(), ".cache", "kairo-yt-resolver");
}

interface KindLayout {
  directory: string;
  extension: string;
  fileLimit: number;
}

/** Persistent store for fetched player scripts and derived solver artifacts. */
export class ScriptDiskCache {
  private readonly layouts: Record<ScriptKind, KindLayout>;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  private readonly sweepIntervalMs: number;
  private sweep: Promise<void> | null = null;
  private nextSweepAt = 0;

  constructor(options: ScriptStoreOptions = {}) {
    const env = options.env ?? process.env;
    const root = options.root ?? cacheRoot(env);
    this.now = options.now ?? Date.now;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.layouts = {
      player: {
        directory: join(root, "player_cache"),
        extension: ".js",
        fileLimit: positiveInt(env.SOLVER_CACHE_SIZE, 50),
      },
      preprocessed: {
        directory: join(root, "preprocessed_cache"),
        extension: ".js",
        fileLimit: positiveInt(env.PREPROCESSED_CACHE_SIZE, 150),
      },
      sts: {
        directory: join(root, "sts_cache"),
        extension: ".txt",
        fileLimit: positiveInt(env.STS_CACHE_SIZE, 150),
      },
    };
  }

  directory(kind: ScriptKind): string {
    return this.layouts[kind].directory;
  }

  async initialize(): Promise<void> {
    for (const kind of Object.keys(this.layouts) as ScriptKind[]) {
      await mkdir(this.layouts[kind].directory, { recursive: true });
    }
    await this.prune();
  }

  async read(kind: ScriptKind, key: string): Promise<string | null> {
    const path = this.pathFor(kind, key);
    try {
      const info = await stat(path);
      if (info.size <= 0) return null;
      await utimes(path, new Date(this.now()), info.mtime).catch(() => {});
      return await readFile(path, "utf8");
    } catch {
      return null;
    }
  }

  async write(kind: ScriptKind, key: string, content: string): Promise<void> {
    const layout = this.layouts[kind];
    const target = this.pathFor(kind, key);
    const temporary = join(layout.directory, `.${key}.${randomUUID()}.tmp`);
    try {
      await mkdir(layout.directory, { recursive: true });
      await writeFile(temporary, content, { flag: "wx" });
      await rename(temporary, target);
      const now = this.now();
      if (!this.sweep && now >= this.nextSweepAt) void this.prune(now);
    } catch {
      await unlink(temporary).catch(() => {});
    }
  }

  prune(now = this.now()): Promise<void> {
    if (this.sweep) return this.sweep;
    this.nextSweepAt = now + this.sweepIntervalMs;
    const task = Promise.all(
      (Object.keys(this.layouts) as ScriptKind[]).map((kind) => this.pruneKind(kind, now)),
    )
      .then(() => undefined)
      .catch(() => {})
      .finally(() => {
        this.sweep = null;
      });
    this.sweep = task;
    return task;
  }

  private pathFor(kind: ScriptKind, key: string): string {
    return join(this.layouts[kind].directory, `${key}${this.layouts[kind].extension}`);
  }

  private async pruneKind(kind: ScriptKind, now: number): Promise<void> {
    const layout = this.layouts[kind];
    const entries = await readdir(layout.directory, { withFileTypes: true }).catch(() => []);
    const kept: Array<{ path: string; usedAt: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(layout.directory, entry.name);
      const info = await stat(path).catch(() => null);
      if (!info) continue;
      const usedAt = info.atimeMs || info.mtimeMs || 0;
      if (!usedAt || now - usedAt > this.maxAgeMs) {
        await unlink(path).catch(() => {});
        continue;
      }
      if (entry.name.endsWith(".tmp")) continue;
      kept.push({ path, usedAt });
    }
    if (kept.length <= layout.fileLimit) return;
    kept.sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of kept.slice(0, kept.length - layout.fileLimit)) {
      await unlink(entry.path).catch(() => {});
    }
  }
}
