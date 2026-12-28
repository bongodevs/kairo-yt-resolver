import { Hono } from "hono";
import {
  getClientsConfig,
  reloadClientsConfig,
  updateClientsConfig,
} from "../../innertube/clients/index.ts";
import {
  resolveIdentifier,
  resolveLiveHttpStream,
  resolvePlayableStream,
  resolveSabrHttpStream,
} from "../../innertube/resolver.ts";
import { log } from "../../log.ts";

export function v1Routes(): Hono {
  const app = new Hono();

  app.get("/resolve", async (c) => {
    const identifier = c.req.query("identifier") ?? "";
    const limitRaw = c.req.query("playlistLimit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) || 100 : 100;
    return c.json(await resolveIdentifier(identifier, limit));
  });

  app.get("/stream", async (c) => {
    const videoId = c.req.query("id")?.trim() ?? "";
    if (!videoId) {
      return c.json({ message: "missing id query parameter", severity: "common" }, 400);
    }
    const preferSabr = c.req.query("sabr") === "1" || c.req.query("prefer") === "sabr";
    const clientId = c.req.query("client")?.trim() || undefined;
    const baseUrl = new URL(c.req.url).origin;

    return c.json(
      await resolvePlayableStream(videoId, { baseUrl, preferSabr, clientId }),
    );
  });

  app.get("/sabr", async (c) => {
    const videoId = c.req.query("id")?.trim() ?? "";
    if (!videoId) {
      return c.json({ message: "missing id query parameter", severity: "common" }, 400);
    }
    const clientId = c.req.query("client")?.trim() || undefined;
    const itagRaw = c.req.query("itag");
    const startMsRaw = c.req.query("startMs");
    const preferredItag = itagRaw ? Number.parseInt(itagRaw, 10) || undefined : undefined;
    const startTimeMs = startMsRaw ? Number.parseInt(startMsRaw, 10) || 0 : 0;

    const { audioStream, selectedFormat } = await resolveSabrHttpStream(videoId, {
      clientId,
      preferredItag,
      startTimeMs,
      signal: c.req.raw.signal,
    });

    const headers: Record<string, string> = {
      "Content-Type": selectedFormat.mimeType ?? "audio/webm",
      "Cache-Control": "no-store",
      "X-SABR-Itag": String(selectedFormat.itag),
    };
    if (selectedFormat.contentLength) {
      headers["X-Audio-Content-Length"] = String(selectedFormat.contentLength);
    }

    return new Response(audioStream, { status: 200, headers });
  });

  app.get("/live", async (c) => {
    const videoId = c.req.query("id")?.trim() ?? "";
    if (!videoId) {
      return c.json({ message: "missing id query parameter", severity: "common" }, 400);
    }
    const clientId = c.req.query("client")?.trim() || undefined;
    const itagRaw = c.req.query("itag");
    const preferredItag = itagRaw ? Number.parseInt(itagRaw, 10) || undefined : undefined;

    const { audioStream, mimeType, itag } = await resolveLiveHttpStream(videoId, {
      clientId,
      preferredItag,
      signal: c.req.raw.signal,
    });

    return new Response(audioStream, {
      status: 200,
      headers: {
        "Content-Type": mimeType || "audio/mp4",
        "Cache-Control": "no-store",
        "X-Live-Itag": String(itag),
      },
    });
  });

  app.get("/clients", (c) => c.json(getClientsConfig()));

  app.patch("/clients", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const save = c.req.query("save") === "1" || c.req.query("save") === "true";
    const updated = updateClientsConfig(body, save);
    log.info("clients", "config updated", {
      saved: save,
      order: updated.clients.filter((e) => e.enabled).map((e) => e.id).join(","),
    });
    return c.json(updated);
  });

  app.post("/clients/reload", (c) => {
    const reloaded = reloadClientsConfig();
    log.info("clients", "config reloaded", {
      order: reloaded.clients.filter((e) => e.enabled).map((e) => e.id).join(","),
    });
    return c.json(reloaded);
  });

  return app;
}
