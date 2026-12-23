import { Hono } from "hono";
import {
  exchangeOrSetOAuthToken,
  getAuthStatus,
  startDeviceOAuth,
} from "../../auth/youtubeAuth.ts";

export function oauthRoutes(): Hono {
  const app = new Hono();

  app.get("/status", (c) => c.json(getAuthStatus()));

  app.post("/device", async (c) => c.json(await startDeviceOAuth()));

  app.post("/token", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      device_code?: string;
      refresh_token?: string;
    };
    return c.json(
      await exchangeOrSetOAuthToken({
        deviceCode: body.device_code,
        refreshToken: body.refresh_token,
      }),
    );
  });

  return app;
}
