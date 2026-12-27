import { createApp } from "./api/app.ts";
import { hasAuthConfigured, hasAuthConfiguredFor, warmAuthPool } from "./auth/youtubeAuth.ts";
import { getPlayerSolver, initializeCipherCache } from "./cipher/ejs.ts";
import { getClientsFor, fetchLivingRoomPoTokenId } from "./innertube/clients/index.ts";
import { errMsg, log } from "./log.ts";
import { getPoToken } from "./pot/manager.ts";

const port = Number.parseInt(process.env.PORT ?? "8787", 10);
const hostname = process.env.HOST ?? "127.0.0.1";
const apiToken = process.env.API_TOKEN?.trim() || "";

export const app = createApp({ apiToken });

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
});

// Initialize persistent cipher disk cache, then warm solver, BotGuard WebPo, and auth lease in background.
const warmStart = Date.now();
void initializeCipherCache()
  .then(() =>
    Promise.allSettled([
      getPlayerSolver(),
      getPoToken(),
      fetchLivingRoomPoTokenId(),
      authEnabled ? warmAuthPool() : Promise.resolve(null),
    ]),
  )
  .then(([solverRes, potRes, lrRes, authRes]) => {
    log.info("app", "warmup complete", {
      sts: solverRes.status === "fulfilled" ? solverRes.value.sts : "deferred",
      pot: potRes.status === "fulfilled" && potRes.value ? "ready" : "deferred",
      lr: lrRes.status === "fulfilled" && lrRes.value ? "ready" : "deferred",
      auth: !authEnabled
        ? "off"
        : authRes.status === "fulfilled" && authRes.value
          ? authRes.value.source
          : "deferred",
      elapsed_ms: Date.now() - warmStart,
    });
  })
  .catch((err) => {
    log.warn("app", "warmup failed", { error: errMsg(err) });
  });
