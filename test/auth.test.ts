import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import {
  exchangeOrSetOAuthToken,
  getAuthStatus,
  startDeviceOAuth,
} from "../src/auth/youtubeAuth.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("YouTube TV OAuth", () => {
  test("requests a TV device code with device metadata", async () => {
    let payload: Record<string, string> = {};
    globalThis.fetch = (async (_input, init) => {
      payload = JSON.parse(String(init?.body)) as Record<string, string>;
      return new Response(
        JSON.stringify({
          device_code: "device-code",
          user_code: "TEST-CODE",
          verification_url: "https://www.google.com/device",
          expires_in: 600,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const flow = await startDeviceOAuth();
    expect(flow).toEqual({
      deviceCode: "device-code",
      userCode: "TEST-CODE",
      verificationUrl: "https://www.google.com/device",
      expiresIn: 600,
      interval: 5,
    });
    expect(payload.client_id).toContain("apps.googleusercontent.com");
    expect(payload.device_id).toMatch(/^[a-f0-9]{32}$/);
    expect(payload.device_model).toBe("ytlr::");
    expect(payload.scope).toContain("gdata.youtube.com");
  });

  test("reports pending authorization and stores the minted refresh token", async () => {
    const replies = [
      new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
      new Response(
        JSON.stringify({
          access_token: "access-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200 },
      ),
    ];
    globalThis.fetch = (async () => replies.shift()!) as typeof fetch;

    await expect(exchangeOrSetOAuthToken({ deviceCode: "device-code" })).rejects.toThrow(
      /authorization_pending/,
    );
    const result = await exchangeOrSetOAuthToken({ deviceCode: "device-code" });
    expect(result.refreshToken).toBe("refresh-token");
    expect(result.tokenType).toBe("Bearer");
    expect(getAuthStatus().hasRefreshToken).toBe(true);
  });

  test("GET /oauth/login renders the device code and polling page", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          device_code: "device-code",
          user_code: "TEST-CODE",
          verification_url: "https://www.google.com/device",
          expires_in: 600,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const res = await createApp().request("/oauth/login");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("TEST-CODE");
    expect(html).toContain("https://www.google.com/device");
    expect(html).toContain("/oauth/token");
    expect(html).toContain("YT_REFRESH_TOKEN");
  });
});
