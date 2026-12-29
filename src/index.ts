import { createApp } from "./api/app.ts";
import { hasAuthConfigured, hasAuthConfiguredFor, warmAuthPool } from "./auth/youtubeAuth.ts";
import { getClientsFor } from "./innertube/clients/index.ts";
import { errMsg, log } from "./log.ts";
import { WorkerPool, workerOptions, potWorkerOptions } from "./workers/pool.ts";

const port = Number.parseInt(process.env.PORT ?? "8787", 10);
const hostname = process.env.HOST ?? "127.0.0.1";
const apiToken = process.env.API_TOKEN?.trim() || "";
const options = workerOptions();
const potOptions = potWorkerOptions();
const potPool = new WorkerPool(potOptions);
const pool = new WorkerPool({ ...options, apiToken, potPool });

export const app = createApp({ apiToken, pool });

const server = Bun.serve({
  hostname,
  port,
  idleTimeout: 255,
  fetch: app.fetch,
});

const authEnabled = hasAuthConfigured();
const playbackClients = getClientsFor("playback")
  .filter((c) => !c.requiresAuth || hasAuthConfiguredFor(c))
  .map((c) => c.id)
  .join(",");

log.info("app", "listening", {
  addr: `http://${server.hostname}:${server.port}`,
  auth: authEnabled,
  playback_clients: playbackClients,
  workers: options.size,
  worker_concurrency: options.concurrency,
  pot_workers: potOptions.size,
});

void potPool.mint({}).catch((err) => log.warn("app", "PoToken warmup failed", { error: errMsg(err) }));

if (authEnabled) {
  void warmAuthPool().catch((err) => log.warn("app", "auth warmup failed", { error: errMsg(err) }));
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  server.stop(true);
  await pool.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
