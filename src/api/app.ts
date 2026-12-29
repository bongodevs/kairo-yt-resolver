import { Hono } from "hono";
import { cors } from "hono/cors";
import { cipherCacheStats } from "../cipher/ejs.ts";
import { streamCacheStats } from "../innertube/resolver.ts";
import { potCacheStats } from "../pot/manager.ts";
import { apiAuth, handleError, handleNotFound, requestLogger } from "./middleware.ts";
import { cipherRoutes } from "./routes/cipher.ts";
import { oauthRoutes } from "./routes/oauth.ts";
import { potRoutes } from "./routes/pot.ts";
import { v1Routes } from "./routes/v1.ts";
import type { WorkerPool } from "../workers/pool.ts";

export function createApp(opts: { apiToken?: string; pool?: WorkerPool; worker?: boolean } = {}): Hono {
  const app = new Hono();

  if (!opts.worker) app.use("*", requestLogger());
  app.use("*", cors());
  app.use("*", apiAuth(opts.apiToken ?? ""));

  app.onError(handleError);
  app.notFound(handleNotFound);

  app.get("/health", (c) => {
    const workers = opts.pool?.status();
    const potWorkers = opts.pool?.potWorkerStatus();
    const ok = (!workers || workers.ready > 0) && (!potWorkers || potWorkers.ready > 0);
    return c.json({
      ok,
      service: "kairo-yt-resolver",
      caches: opts.pool?.cacheStats() ?? {
        ...potCacheStats(),
        ...cipherCacheStats(),
        ...streamCacheStats(),
      },
      ...(workers ? { workers } : {}),
      ...(potWorkers ? { potWorkers } : {}),
    }, ok ? 200 : 503);
  });

  if (opts.pool) {
    const pool = opts.pool;
    app.use("*", async (c, next) => {
      const path = c.req.path;
      if (path.startsWith("/oauth/") || path === "/v1/clients" || path === "/v1/clients/reload" ||
        ["/ping", "/minter_cache", "/invalidate_caches", "/invalidate_it"].includes(path) ||
        (pool.hasDedicatedPot && ["/token", "/generate", "/get_pot"].includes(path))) {
        return next();
      }
      return pool.fetch(c.req.raw);
    });
  }

  app.route("/v1", v1Routes());
  app.route("/oauth", oauthRoutes());
  app.route("/", potRoutes(opts.pool));
  app.route("/", cipherRoutes());

  return app;
}
