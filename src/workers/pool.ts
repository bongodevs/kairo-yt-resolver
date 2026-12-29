import { availableParallelism } from "node:os";
import { MessageChannel, Worker } from "node:worker_threads";
import { getAuthAvailability, getYoutubeAuth, reportAuthFailure, type YoutubeAuthLease } from "../auth/youtubeAuth.ts";
import { getClientsConfig } from "../innertube/clients/config.ts";
import { errMsg, log } from "../log.ts";
import { parseIdentifier } from "../routes.ts";
import { cacheKey, reuseWindowMs, type PoTokenBundle, type PoTokenRequest } from "../pot/manager.ts";
import { ResolverError } from "../types.ts";
import { TokenCache } from "../pot/cache.ts";
import type { LeaseReply, ResponseEvent, WorkerEvent, WorkerRequest, WorkerStats } from "./protocol.ts";

interface Job {
  request: Request;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  deadline: number;
}

interface Slot {
  worker: Worker;
  ready: boolean;
  lastSeen: number;
  active: Set<(error: Error) => void>;
  controls: Set<(error: Error) => void>;
  stats?: WorkerStats;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function workerOptions() {
  return {
    size: positiveInt(process.env.WORKER_COUNT, Math.max(1, Math.min(4, availableParallelism() - 1))),
    concurrency: positiveInt(process.env.WORKER_CONCURRENCY, 8),
    queueSize: positiveInt(process.env.WORKER_QUEUE_SIZE, 128),
  };
}

export function potWorkerOptions() {
  return {
    size: positiveInt(process.env.POT_WORKERS, 1),
    concurrency: 1,
    queueSize: positiveInt(process.env.POT_MAX_PENDING, 256),
    potTimeoutMs: positiveInt(process.env.POT_REQUEST_TIMEOUT, 30_000),
    warmup: false,
  };
}

function unavailable(message: string) {
  return new ResolverError(message, 503, "fault");
}

function potTimedOut() {
  return new ResolverError("PoToken generation timed out", 504, "suspicious");
}

function aborted() {
  return new ResolverError("Client aborted request", 499, "common");
}

export class WorkerPool {
  private readonly slots: Array<Slot | undefined>;
  private readonly queue: Job[] = [];
  private readonly leaseIds = new WeakMap<YoutubeAuthLease, number>();
  private readonly leases = new Map<number, YoutubeAuthLease>();
  private readonly potInFlight = new Map<string, Promise<PoTokenBundle | null>>();
  private readonly potCache?: TokenCache;
  private readonly name: "resolver" | "pot";
  private invalidation = Promise.resolve();
  private paused = false;
  private readonly watchdog: ReturnType<typeof setInterval>;
  private nextLeaseId = 0;
  private cursor = 0;
  private closed = false;

  constructor(private readonly options: ReturnType<typeof workerOptions> & { apiToken?: string; warmup?: boolean; potPool?: WorkerPool; potTimeoutMs?: number }) {
    this.name = options.potTimeoutMs ? "pot" : "resolver";
    if (options.potTimeoutMs) this.potCache = new TokenCache(positiveInt(process.env.POT_CACHE_SIZE, 200));
    this.slots = Array(options.size);
    for (let i = 0; i < options.size; i++) this.spawn(i, i === 0 && options.warmup !== false);
    this.watchdog = setInterval(() => {
      for (const slot of this.slots) {
        if (slot?.ready && Date.now() - slot.lastSeen > 45_000) {
          slot.ready = false;
          log.warn("worker", "heartbeat expired", { pool: this.name, id: this.slots.indexOf(slot) + 1 });
          void slot.worker.terminate();
        }
      }
    }, 5000);
    this.watchdog.unref();
  }

  fetch(request: Request): Promise<Response> {
    if (this.closed) return Promise.reject(unavailable("Worker pool is shutting down"));
    if (request.signal.aborted) return Promise.reject(aborted());
    const pending = this.queue.length + (this.options.potTimeoutMs ? this.status().active : 0);
    if (pending >= this.options.queueSize && (this.options.potTimeoutMs || !this.available())) {
      return Promise.reject(unavailable("Worker request queue is full"));
    }
    return new Promise((resolve, reject) => {
      const remove = (error: Error) => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        job.cleanup();
        reject(error);
      };
      const onAbort = () => remove(aborted());
      const timeoutMs = this.options.potTimeoutMs ?? 30_000;
      const timeoutError = () => this.options.potTimeoutMs ? potTimedOut() : unavailable("Worker queue timed out");
      const timeout = setTimeout(() => remove(timeoutError()), timeoutMs);
      const job: Job = {
        request, resolve, reject, deadline: performance.now() + timeoutMs,
        cleanup: () => {
          clearTimeout(timeout);
          request.signal.removeEventListener("abort", onAbort);
        },
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(job);
      this.drain();
    });
  }

  private available(request?: Request): Slot | undefined {
    if (this.closed || this.paused) return;
    let start = this.cursor;
    if (request) {
      const url = new URL(request.url);
      if (this.options.potTimeoutMs) {
        start = Number(Bun.hash(url.searchParams.get("key") ?? "") % BigInt(this.slots.length));
      } else if (["/get_sts", "/decrypt_signature", "/resolve_url", "/generate", "/token", "/get_pot"].includes(url.pathname)) {
        start = 0;
      } else {
        let id: string | undefined;
        if (url.pathname === "/v1/stream" || url.pathname === "/v1/sabr" || url.pathname === "/v1/live") {
          id = url.searchParams.get("id")?.trim();
        } else if (url.pathname === "/v1/resolve") {
          const route = parseIdentifier(url.searchParams.get("identifier") ?? "");
          if (route?.kind === "video") id = route.id;
          else if (route?.kind === "playlist" || route?.kind === "mix") id = route.selectedVideoId;
        }
        if (id) start = Number(Bun.hash(id) % BigInt(this.slots.length));
      }
    }
    let best: Slot | undefined;
    for (let offset = 0; offset < this.slots.length; offset++) {
      const slot = this.slots[(start + offset) % this.slots.length];
      if (slot?.ready && slot.active.size < this.options.concurrency && (!best || slot.active.size < best.active.size)) best = slot;
    }
    return best;
  }

  private drain() {
    while (this.queue.length) {
      const slot = this.available(this.queue[0]!.request);
      if (!slot) return;
      this.cursor = (this.slots.indexOf(slot) + 1) % this.slots.length;
      const job = this.queue.shift()!;
      job.cleanup();
      if (performance.now() >= job.deadline) {
        job.reject(this.options.potTimeoutMs ? potTimedOut() : unavailable("Worker queue timed out"));
        continue;
      }
      void this.dispatch(slot, job);
    }
  }

  private async dispatch(slot: Slot, job: Job) {
    const { request, resolve, reject } = job;
    const { port1, port2 } = new MessageChannel();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let pullDone: (() => void) | undefined;
    let responded = false;
    let canceled = false;
    let finished = false;
    let sent = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      pullDone?.();
      port1.close();
      if (!sent) port2.close();
      request.signal.removeEventListener("abort", cancel);
      slot.active.delete(fail);
      this.drain();
    };
    const fail = (error: Error) => {
      if (finished) return;
      if (!canceled) {
        if (responded) controller?.error(error);
        else reject(error);
      }
      finish();
    };
    const cancel = () => {
      if (finished || canceled) return;
      canceled = true;
      if (!responded) reject(aborted());
      else controller?.error(aborted());
      pullDone?.();
      if (sent) port1.postMessage("cancel");
      else finish();
    };
    slot.active.add(fail);
    if (this.options.potTimeoutMs) {
      deadline = setTimeout(() => {
        slot.ready = false;
        fail(potTimedOut());
        void slot.worker.terminate();
      }, Math.max(0, job.deadline - performance.now()));
    }
    request.signal.addEventListener("abort", cancel, { once: true });
    port1.on("message", (message: ResponseEvent) => {
      if (finished) return;
      slot.lastSeen = Date.now();
      if (message.type === "end" || message.type === "error") this.updateStats(slot, message.stats);
      switch (message.type) {
        case "response": {
          if (canceled) return;
          const body = message.hasBody ? new ReadableStream<Uint8Array>({
            start: (c) => { controller = c; },
            pull: () => new Promise<void>((done) => {
              pullDone = done;
              port1.postMessage("pull");
            }),
            cancel: () => {
              canceled = true;
              pullDone?.();
              if (!finished) port1.postMessage("cancel");
            },
          }, { highWaterMark: 0 }) : null;
          responded = true;
          resolve(new Response(body, { status: message.status, statusText: message.statusText, headers: message.headers }));
          break;
        }
        case "chunk":
          if (!canceled) controller?.enqueue(message.value);
          pullDone?.();
          pullDone = undefined;
          break;
        case "end":
          if (!canceled) {
            if (responded) controller?.close();
            else reject(unavailable("Worker ended before sending a response"));
          }
          finish();
          break;
        case "error":
          fail(unavailable(message.message));
          break;
      }
    });
    try {
      const body = request.body ? await request.arrayBuffer() : null;
      if (finished) return;
      if (request.signal.aborted) return cancel();
      const message: WorkerRequest = {
        type: "request", port: port2, url: request.url, method: request.method,
        headers: [...request.headers], body, config: getClientsConfig(), auth: getAuthAvailability(),
      };
      slot.worker.postMessage(message, body ? [port2, body] : [port2]);
      sent = true;
    } catch (error) {
      fail(unavailable(errMsg(error)));
    }
  }

  private spawn(index: number, warmup: boolean, attempt = 0) {
    if (this.closed) return;
    const retry = (nextWarmup: boolean, nextAttempt: number) => {
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(nextAttempt, 5));
      setTimeout(() => this.spawn(index, nextWarmup, nextAttempt), delay).unref();
    };
    let worker: Worker;
    try {
      worker = new Worker(new URL("./entry.ts", import.meta.url), {
        workerData: {
          apiToken: this.options.apiToken, warmup,
          potOnly: Boolean(this.options.potTimeoutMs), delegatePot: Boolean(this.options.potPool),
        },
      });
    } catch (error) {
      log.error("worker", "could not start", { pool: this.name, id: index + 1, error: errMsg(error) });
      retry(warmup, attempt + 1);
      return;
    }
    const slot: Slot = { worker, ready: false, lastSeen: Date.now(), active: new Set(), controls: new Set() };
    this.slots[index] = slot;
    let started = false;
    const startup = setTimeout(() => void worker.terminate(), 30_000);
    worker.on("message", (event: WorkerEvent) => {
      slot.lastSeen = Date.now();
      if (event.type === "ready" || event.type === "stats") {
        this.updateStats(slot, event.stats);
        if (event.type === "ready") {
          clearTimeout(startup);
          slot.ready = true;
          started = true;
          log.info("worker", "ready", { pool: this.name, id: index + 1 });
          this.drain();
        }
      } else {
        void this.handleRpc(event);
      }
    });
    worker.on("error", (error) => log.error("worker", "failed", { pool: this.name, id: index + 1, error: errMsg(error) }));
    worker.on("exit", (code) => {
      clearTimeout(startup);
      slot.ready = false;
      for (const fail of slot.active) fail(unavailable("Worker stopped during request"));
      for (const fail of slot.controls) fail(unavailable("Worker stopped during invalidation"));
      this.slots[index] = undefined;
      if (!this.closed) {
        log.warn("worker", "restarting", { pool: this.name, id: index + 1, code });
        retry(false, started ? 0 : attempt + 1);
      }
    });
  }

  private updateStats(slot: Slot, stats: WorkerStats) {
    if (!slot.stats || stats.revision > slot.stats.revision) slot.stats = stats;
  }

  private async handleRpc(event: Exclude<WorkerEvent, { type: "ready" | "stats" }>) {
    const { port } = event;
    try {
      let value: LeaseReply | PoTokenBundle = null;
      if (event.type === "auth") {
        for (const [id, lease] of this.leases) {
          if (lease.expiresAt + 3_600_000 < Date.now()) this.leases.delete(id);
        }
        const lease = await getYoutubeAuth(event.target, event.forceRefresh);
        if (lease) {
          let id = this.leaseIds.get(lease);
          if (id === undefined) {
            id = ++this.nextLeaseId;
            this.leaseIds.set(lease, id);
          }
          this.leases.set(id, lease);
          value = { id, lease };
        }
      } else if (event.type === "pot") {
        value = await this.mint(event.request);
      } else {
        const lease = this.leases.get(event.leaseId) ?? null;
        this.leases.delete(event.leaseId);
        await reportAuthFailure(lease, event.kind, event.reason);
      }
      port.postMessage({ value, auth: getAuthAvailability() });
    } catch (error) {
      port.postMessage({
        error: errMsg(error), auth: getAuthAvailability(),
        ...(error instanceof ResolverError ? { status: error.status, severity: error.severity } : {}),
      });
    } finally {
      port.close();
    }
  }

  get hasDedicatedPot() {
    return Boolean(this.options.potPool);
  }

  potWorkerStatus() {
    return this.options.potPool?.status();
  }

  mint(request: PoTokenRequest): Promise<PoTokenBundle | null> {
    if (this.closed) return Promise.reject(unavailable("Worker pool is shutting down"));
    if (this.options.potPool) return this.options.potPool.mint(request);
    if (!this.options.potTimeoutMs) return Promise.reject(unavailable("PoToken workers are unavailable"));
    const key = cacheKey(request);
    if (!request.refresh) {
      const cached = this.potCache?.get(key);
      if (cached && Date.now() - cached.generatedAt < reuseWindowMs(request)) return Promise.resolve(cached);
      const existing = this.potInFlight.get(key);
      if (existing) return existing;
    } else {
      this.potCache?.remove(key);
    }
    const task = this.fetch(new Request(`http://pot.internal/mint?key=${Bun.hash(key)}`, {
      method: "POST", body: JSON.stringify(request),
    })).then(async (response) => {
      const bundle = await response.json() as PoTokenBundle | null;
      if (bundle && this.potInFlight.get(key) === task) this.potCache?.put(key, bundle);
      return bundle;
    }).finally(() => {
      if (this.potInFlight.get(key) === task) this.potInFlight.delete(key);
    });
    this.potInFlight.set(key, task);
    return task;
  }

  status() {
    return {
      configured: this.options.size,
      ready: this.slots.filter((slot) => slot?.ready).length,
      active: this.slots.reduce((sum, slot) => sum + (slot?.active.size ?? 0), 0),
      queued: this.queue.length,
      concurrency: this.options.concurrency,
      queueLimit: this.options.queueSize,
      workers: Array.from(this.slots, (slot, index) => ({ id: index + 1, ready: slot?.ready ?? false, active: slot?.active.size ?? 0 })),
    };
  }

  cacheStats() {
    const totals = { pot: 0, solver: 0, preprocessed: 0, sts: 0, stream: 0 };
    for (const slot of [...this.slots, ...(this.options.potPool?.slots ?? [])]) {
      if (!slot?.stats || !slot.ready) continue;
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += slot.stats.caches[key];
    }
    const potCache = this.options.potPool?.potCache ?? this.potCache;
    if (potCache) totals.pot = potCache.size;
    return totals;
  }

  potStatus() {
    const target = this.options.potPool ?? this;
    const workers = target.slots.flatMap((slot, index) => slot?.ready && slot.stats ? [{ id: index + 1, ...slot.stats.pot }] : []);
    const active = workers.filter((worker) => worker.hasMinter && (worker.expiresAt ?? 0) > Date.now());
    const sample = active.sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))[0];
    return {
      hasMinter: Boolean(sample), source: sample?.source ?? null, attested: sample?.attested ?? false,
      expiresAt: sample?.expiresAt ?? null, mintCount: workers.reduce((sum, worker) => sum + worker.mintCount, 0),
      mintThreshold: workers.reduce((sum, worker) => sum + worker.mintThreshold, 0),
      potCacheSize: this.cacheStats().pot, remote: Boolean(process.env.WEBPO_URL?.trim()), workers,
    };
  }

  invalidate(minter: boolean): Promise<void> {
    const target = this.options.potPool ?? this;
    const task = target.invalidation.catch(() => {}).then(async () => {
      target.paused = true;
      target.potInFlight.clear();
      target.potCache?.clear();
      try {
        await target.invalidateWorkers(minter);
      } finally {
        target.paused = false;
        target.drain();
      }
    });
    target.invalidation = task;
    return task;
  }

  private async invalidateWorkers(minter: boolean) {
    const results = await Promise.allSettled(this.slots.map((slot) => {
      if (!slot?.ready) return;
      return new Promise<void>((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        const cleanup = () => {
          clearTimeout(timeout);
          port1.close();
          slot.controls.delete(fail);
        };
        const fail = (error: Error) => {
          cleanup();
          reject(error);
        };
        const timeout = setTimeout(() => fail(unavailable("Worker invalidation timed out")), (this.options.potTimeoutMs ?? 5000) + 5000);
        slot.controls.add(fail);
        port1.once("message", (stats: WorkerStats) => {
          this.updateStats(slot, stats);
          cleanup();
          resolve();
        });
        try {
          slot.worker.postMessage({ type: "invalidate", port: port2, minter } satisfies WorkerRequest, [port2]);
        } catch (error) {
          port2.close();
          fail(unavailable(errMsg(error)));
        }
      });
    }));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.potCache?.clear();
    this.potInFlight.clear();
    clearInterval(this.watchdog);
    for (const job of this.queue.splice(0)) {
      job.cleanup();
      job.reject(unavailable("Worker pool is shutting down"));
    }
    await Promise.all([...this.slots.map((slot) => slot?.worker.terminate()), this.options.potPool?.close()]);
  }
}
