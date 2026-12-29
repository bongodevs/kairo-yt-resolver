import { MessageChannel, parentPort, workerData } from "node:worker_threads";
import { setAuthDelegate, type AuthAvailability, type YoutubeAuthLease } from "../auth/youtubeAuth.ts";
import { setClientsConfig } from "../innertube/clients/config.ts";
import { fetchLivingRoomPoTokenId } from "../innertube/clients/index.ts";
import { errMsg, log } from "../log.ts";
import { getPoToken, getPoTokenStatus, invalidatePoTokenCaches, invalidatePoTokenMinter, potCacheStats, setPoTokenDelegate, type PoTokenBundle, type PoTokenRequest } from "../pot/manager.ts";
import { ResolverError, type Severity } from "../types.ts";
import type { LeaseReply, ResponseEvent, WorkerEvent, WorkerRequest, WorkerStats } from "./protocol.ts";

const parent = parentPort!;
const cipher = workerData.potOnly ? null : await import("../cipher/ejs.ts");
const resolver = workerData.potOnly ? null : await import("../innertube/resolver.ts");
const app = workerData.potOnly ? null : (await import("../api/app.ts")).createApp({ apiToken: workerData.apiToken, worker: true });
let revision = 0;
let minting: Promise<void> | undefined;
let auth: AuthAvailability = { configured: false, TV: false, VR: false, COOKIE: false };
const leaseIds = new WeakMap<YoutubeAuthLease, number>();

function workerCall<T>(event: Omit<Extract<WorkerEvent, { type: "auth" }>, "port"> |
  Omit<Extract<WorkerEvent, { type: "authFailure" }>, "port"> |
  Omit<Extract<WorkerEvent, { type: "pot" }>, "port">): Promise<T> {
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    port1.once("message", (reply: { value: T; auth: AuthAvailability; error?: string; status?: number; severity?: Severity }) => {
      port1.close();
      auth = reply.auth;
      if (reply.error) reject(new ResolverError(reply.error, reply.status ?? 500, reply.severity ?? "fault"));
      else resolve(reply.value);
    });
    parent.postMessage({ ...event, port: port2 }, [port2]);
  });
}

setAuthDelegate({
  availability: () => auth,
  acquire: async (target, forceRefresh) => {
    const reply = await workerCall<LeaseReply>({ type: "auth", target, forceRefresh });
    if (!reply) return null;
    leaseIds.set(reply.lease, reply.id);
    return reply.lease;
  },
  report: async (lease, kind, reason) => {
    const leaseId = leaseIds.get(lease);
    if (leaseId !== undefined) await workerCall({ type: "authFailure", leaseId, kind, reason });
  },
});

if (workerData.delegatePot) {
  setPoTokenDelegate((request) => workerCall<PoTokenBundle | null>({ type: "pot", request }));
}

function stats(): WorkerStats {
  return {
    revision: ++revision,
    caches: {
      ...potCacheStats(),
      ...(cipher?.cipherCacheStats() ?? { solver: 0, preprocessed: 0, sts: 0 }),
      ...(resolver?.streamCacheStats() ?? { stream: 0 }),
    },
    pot: getPoTokenStatus(),
  };
}

parent.on("message", async (message: WorkerRequest) => {
  if (message.type === "invalidate") {
    await minting;
    if (message.minter) invalidatePoTokenMinter();
    else invalidatePoTokenCaches();
    message.port.postMessage(stats());
    message.port.close();
    return;
  }
  if (workerData.potOnly) {
    const task = serve(message);
    minting = task;
    await task;
    if (minting === task) minting = undefined;
  } else {
    void serve(message);
  }
});

async function serve(message: Extract<WorkerRequest, { type: "request" }>) {
  const { port } = message;
  const abort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let reading = false;
  let ended = false;
  const send = (event: ResponseEvent) => port.postMessage(event);
  const finish = (event: { type: "end" } | { type: "error"; message: string }) => {
    if (ended) return;
    ended = true;
    send({ ...event, stats: stats() });
    port.close();
  };

  port.on("message", async (command: "pull" | "cancel") => {
    if (ended) return;
    if (command === "cancel") {
      abort.abort();
      if (reader) {
        await reader.cancel().catch(() => {});
        finish({ type: "end" });
      }
      return;
    }
    if (!reader || reading) return;
    reading = true;
    try {
      const { done, value } = await reader.read();
      if (done) finish({ type: "end" });
      else if (!ended) send({ type: "chunk", value });
    } catch (error) {
      finish({ type: "error", message: errMsg(error) });
    } finally {
      reading = false;
    }
  });

  try {
    setClientsConfig(message.config);
    auth = message.auth;
    const head = message.method === "HEAD";
    const request = new Request(message.url, {
      method: head ? "GET" : message.method,
      headers: message.headers,
      body: message.body,
      signal: abort.signal,
    });
    const response = app ? await app.fetch(request) : Response.json(await getPoToken(await request.json() as PoTokenRequest));
    if (abort.signal.aborted) {
      await response.body?.cancel().catch(() => {});
      finish({ type: "end" });
      return;
    }
    if (head) {
      abort.abort();
      await response.body?.cancel().catch(() => {});
    } else reader = response.body?.getReader();
    send({ type: "response", status: response.status, statusText: response.statusText, headers: [...response.headers], hasBody: Boolean(reader) });
    if (!reader) finish({ type: "end" });
  } catch (error) {
    finish({ type: "error", message: errMsg(error) });
  }
}

if (cipher) await cipher.initializeCipherCache().catch((error) => log.warn("worker", "cache initialization failed", { error: errMsg(error) }));
parent.postMessage({ type: "ready", stats: stats() } satisfies WorkerEvent);
setInterval(() => parent.postMessage({ type: "stats", stats: stats() } satisfies WorkerEvent), 5000).unref();

if (workerData.warmup && cipher) {
  const warmStart = Date.now();
  void Promise.allSettled([cipher.getPlayerSolver(), workerData.delegatePot ? Promise.resolve(null) : getPoToken(), fetchLivingRoomPoTokenId()]).then(([solver, pot, lr]) => {
    log.info("worker", "warmup complete", {
      sts: solver.status === "fulfilled" ? solver.value.sts : "deferred",
      pot: pot.status === "fulfilled" && pot.value ? "ready" : "deferred",
      lr: lr.status === "fulfilled" && lr.value ? "ready" : "deferred",
      elapsed_ms: Date.now() - warmStart,
    });
    parent.postMessage({ type: "stats", stats: stats() } satisfies WorkerEvent);
  });
}
