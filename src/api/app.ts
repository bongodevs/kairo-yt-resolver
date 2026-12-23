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

export function createApp(opts: { apiToken?: string } = {}): Hono {
  const app = new Hono();

  app.use("*", requestLogger());
  app.use("*", cors());
  app.use("*", apiAuth(opts.apiToken ?? ""));

  app.onError(handleError);
  app.notFound(handleNotFound);

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "kairo-yt-resolver",
      caches: {
        ...potCacheStats(),
        ...cipherCacheStats(),
        ...streamCacheStats(),
      },
    }),
  );

  app.route("/v1", v1Routes());
  app.route("/oauth", oauthRoutes());
  app.route("/", potRoutes());
  app.route("/", cipherRoutes());

  return app;
}
