import { Hono } from "hono";
import { decryptSignature, getPlayerSolver, resolvePlaybackUrl } from "../../cipher/ejs.ts";

export function cipherRoutes(): Hono {
  const app = new Hono();

  app.post("/get_sts", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { player_url?: string };
    const solver = await getPlayerSolver(body.player_url);
    return c.json({ sts: solver.sts });
  });

  app.post("/decrypt_signature", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      encrypted_signature?: string;
      n_param?: string;
      player_url?: string;
    };
    if (!body.player_url) {
      return c.json({ message: "missing player_url", severity: "common" }, 400);
    }
    const res = await decryptSignature({
      playerUrl: body.player_url,
      encryptedSignature: body.encrypted_signature,
      nParam: body.n_param,
    });
    return c.json({
      decrypted_signature: res.decryptedSignature,
      decrypted_n: res.decryptedN,
    });
  });

  app.post("/resolve_url", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      stream_url?: string;
      player_url?: string;
      encrypted_signature?: string;
      signature_key?: string;
      n_param?: string;
    };
    if (!body.stream_url || !body.player_url) {
      return c.json({ message: "missing stream_url or player_url", severity: "common" }, 400);
    }
    const resolved_url = await resolvePlaybackUrl({
      streamUrl: body.stream_url,
      playerUrl: body.player_url,
      encryptedSignature: body.encrypted_signature,
      signatureKey: body.signature_key,
      nParam: body.n_param,
    });
    return c.json({ resolved_url });
  });

  return app;
}
