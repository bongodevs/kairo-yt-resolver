import { type Context, Hono } from "hono";
import {
  getPoToken,
  getPoTokenStatus,
  invalidatePoTokenCaches,
  invalidatePoTokenMinter,
} from "../../pot/manager.ts";

async function handlePoToken(c: Context) {
  const body =
    c.req.method === "POST"
      ? ((await c.req.json().catch(() => ({}))) as Record<string, unknown>)
      : {};

  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = body[key];
      if (typeof val === "string" && val.trim()) return val.trim();
      const q = c.req.query(key);
      if (q?.trim()) return q.trim();
    }
    return undefined;
  };

  const refresh =
    body.refresh === true ||
    body.bypass_cache === true ||
    body.bypassCache === true ||
    c.req.query("refresh") === "1" ||
    c.req.query("refresh") === "true" ||
    c.req.query("bypass_cache") === "1";

  const visitorData = pick("visitorData", "visitor_data");
  const videoId = pick("videoId", "video_id");
  const client = pick("client");
  const contentBinding = pick("contentBinding", "content_binding");

  const pot = await getPoToken({
    visitorData,
    videoId,
    client,
    contentBinding,
    refresh,
  });

  if (!pot) {
    return c.json({ message: "failed to mint YouTube poToken", severity: "suspicious" }, 502);
  }

  const effectiveBinding = pot.contentBinding ?? contentBinding ?? videoId ?? pot.visitorData;
  const ttl = Math.max(0, Math.floor((pot.expiresAt - Date.now()) / 1000));
  return c.json({
    ...pot,
    contentBinding: effectiveBinding,
    ttl,
  });
}

export function potRoutes(): Hono {
  const app = new Hono();

  for (const path of ["/token", "/generate", "/get_pot"]) {
    app.get(path, handlePoToken);
    app.post(path, handlePoToken);
  }

  app.get("/ping", (c) => c.json({ ok: true, ...getPoTokenStatus() }));
  app.get("/minter_cache", (c) => c.json(getPoTokenStatus()));
  app.post("/invalidate_caches", (c) => {
    invalidatePoTokenCaches();
    return c.json({ ok: true });
  });
  app.post("/invalidate_it", (c) => {
    invalidatePoTokenMinter();
    return c.json({ ok: true });
  });

  return app;
}
