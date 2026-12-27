import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import {
  exchangeOrSetOAuthToken,
  getAuthStatus,
  getYoutubeAuth,
  hasAuthConfigured,
  hasAuthConfiguredFor,
  normalizeOauthClient,
  reportAuthFailure,
  resetAuthStateForTest,
  startDeviceOAuth,
} from "../src/auth/youtubeAuth.ts";
import {
  ANDROID_VR_CLIENT,
  TV_CLIENT,
  getClientsFor,
  WEB_CLIENT,
  reloadClientsConfig,
  updateClientsConfig,
} from "../src/innertube/clients/index.ts";
import { parseMixPlaylist } from "../src/innertube/parse.ts";
import { resolvePlayableStream } from "../src/innertube/resolver.ts";

const originalFetch = globalThis.fetch;
const ENV_KEYS = [
  "YT_REFRESH_TOKEN",
  "YT_VR_REFRESH_TOKEN",
  "YT_COOKIE",
  "YT_OAUTH_CLIENT_ID",
  "YT_OAUTH_CLIENT_SECRET",
  "KEYS_API_URL",
  "KEYS_API_TOKEN",
  "KEYS_API_PROVIDER",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetAuthStateForTest();
  reloadClientsConfig();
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
      client: "TV",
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

  test("parseMixPlaylist supports ANDROID_VR singleColumnWatchNextResults", () => {
    const mix = parseMixPlaylist({
      contents: {
        singleColumnWatchNextResults: {
          playlist: {
            playlist: {
              title: "VR Mix",
              contents: [
                {
                  playlistPanelVideoRenderer: {
                    videoId: "dQw4w9WgXcQ",
                    title: { simpleText: "Track 1" },
                    shortBylineText: { runs: [{ text: "Artist 1" }] },
                    lengthText: { simpleText: "3:32" },
                  },
                },
              ],
            },
          },
        },
      },
    });
    expect(mix?.name).toBe("VR Mix");
    expect(mix?.tracks.length).toBe(1);
    expect(mix?.tracks[0].identifier).toBe("dQw4w9WgXcQ");
  });
});

describe("ANDROID_VR client and VR OAuth", () => {
  test("ANDROID_VR is enabled for playback before TVHTML5 in clients.json", () => {
    const playbackIds = getClientsFor("playback").map((c) => c.id);
    expect(playbackIds.indexOf("ANDROID_VR")).toBe(0);
    expect(playbackIds.indexOf("TVHTML5")).toBe(1);
  });

  test("ANDROID_VR_CLIENT matches youtube-source Pico VR config", () => {
    expect(ANDROID_VR_CLIENT.id).toBe("ANDROID_VR");
    expect(ANDROID_VR_CLIENT.clientName).toBe("ANDROID_VR");
    expect(ANDROID_VR_CLIENT.clientVersion).toBe("1.64.34");
    expect(ANDROID_VR_CLIENT.androidSdkVersion).toBe(29);
    expect(ANDROID_VR_CLIENT.userAgent).toContain("com.google.android.apps.youtube.vr.pico/1.64.34");
    expect(ANDROID_VR_CLIENT.supportsOAuth).toBe(true);
    expect(ANDROID_VR_CLIENT.oauthClient).toBe("VR");
    expect(ANDROID_VR_CLIENT.extraClient).toEqual({
      deviceMake: "Pico",
      deviceModel: "A8110",
      osName: "Android",
      osVersion: "10",
    });
  });

  test("normalizeOauthClient maps aliases and rejects unknown clients", () => {
    expect(normalizeOauthClient()).toBe("TV");
    expect(normalizeOauthClient("tvhtml5")).toBe("TV");
    expect(normalizeOauthClient("vr")).toBe("VR");
    expect(normalizeOauthClient("ANDROID_VR")).toBe("VR");
    expect(() => normalizeOauthClient("IOS")).toThrow("Unknown OAuth client");
  });

  test("GET /oauth/vr/login and POST /oauth/vr/device use VR OAuth client", async () => {
    const payloads: Array<Record<string, string>> = [];
    globalThis.fetch = (async (_input, init) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, string>);
      return new Response(
        JSON.stringify({
          device_code: "vr-device-code",
          user_code: "VR-CODE",
          verification_url: "https://www.google.com/device",
          expires_in: 600,
          interval: 5,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const app = createApp();
    const loginRes = await app.request("/oauth/vr/login");
    expect(loginRes.status).toBe(200);
    const html = await loginRes.text();
    expect(html).toContain("YouTube VR Login");
    expect(html).toContain("VR-CODE");
    expect(html).toContain("YT_VR_REFRESH_TOKEN");

    const devRes = await app.request("/oauth/vr/device", { method: "POST" });
    expect(devRes.status).toBe(200);
    expect(await devRes.json()).toMatchObject({ client: "VR", userCode: "VR-CODE" });

    expect(payloads[0].client_id).toBe(
      "652469312169-4lvs9bnhr9lpns9v451j5oivd81vjvu1.apps.googleusercontent.com",
    );
    expect(payloads[0].scope).toBe("https://www.googleapis.com/auth/youtube");
    expect(payloads[0].device_model).toBe("PICO4");
    expect(payloads[1].device_model).toBe("PICO4");
  });

  test("TV-only and VR-only refresh tokens stay isolated", async () => {
    delete process.env.KEYS_API_URL;
    delete process.env.KEYS_API_TOKEN;
    delete process.env.YT_COOKIE;
    delete process.env.YT_REFRESH_TOKEN;
    process.env.YT_VR_REFRESH_TOKEN = "vr-rt-1";

    expect(hasAuthConfigured()).toBe(true);
    expect(hasAuthConfiguredFor(ANDROID_VR_CLIENT, "oauth")).toBe(true);
    expect(hasAuthConfiguredFor(TV_CLIENT, "oauth")).toBe(false);

    resetAuthStateForTest();
    delete process.env.YT_VR_REFRESH_TOKEN;
    process.env.YT_REFRESH_TOKEN = "tv-rt-1";

    expect(hasAuthConfiguredFor(TV_CLIENT, "oauth")).toBe(true);
    expect(hasAuthConfiguredFor(ANDROID_VR_CLIENT, "oauth")).toBe(false);
  });

  test("keys-api supports nested youtube/tv, youtube/vr, and youtube/cookie providers", async () => {
    process.env.KEYS_API_URL = "http://keys.local";
    process.env.KEYS_API_TOKEN = "secret";

    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = method === "PATCH" && init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url, body });

      if (url === "http://keys.local/api/youtube/vr") {
        return new Response(
          JSON.stringify({
            id: "vr-key-1",
            name: "vr-burner",
            secrets: {
              access_token: "vr-access-1",
              access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          }),
        );
      }
      if (url === "http://keys.local/api/youtube/tv") {
        return new Response(
          JSON.stringify({
            id: "tv-key-1",
            name: "tv-burner",
            secrets: {
              access_token: "tv-access-1",
              access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          }),
        );
      }
      if (url === "http://keys.local/api/youtube/cookie") {
        return new Response(
          JSON.stringify({
            id: "cookie-key-1",
            name: "cookie-burner",
            secrets: { cookie: "SID=abc; SAPISID=xyz" },
          }),
        );
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ ok: true }));
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    expect(hasAuthConfiguredFor(TV_CLIENT)).toBe(true);
    expect(hasAuthConfiguredFor(ANDROID_VR_CLIENT)).toBe(true);
    expect(hasAuthConfiguredFor(WEB_CLIENT)).toBe(true);

    const vrLease = await getYoutubeAuth("VR");
    const tvLease = await getYoutubeAuth("TV");
    const cookieLease = await getYoutubeAuth("COOKIE");

    expect(vrLease).toMatchObject({ keysApiProvider: "youtube/vr", authorization: "Bearer vr-access-1" });
    expect(tvLease).toMatchObject({ keysApiProvider: "youtube/tv", authorization: "Bearer tv-access-1" });
    expect(cookieLease).toMatchObject({
      keysApiProvider: "youtube/cookie",
      cookie: "SID=abc; SAPISID=xyz",
    });

    await reportAuthFailure(vrLease, "TOKEN_DEAD", "ANDROID_VR: HTTP 401");
    await reportAuthFailure(cookieLease, "COOKIE_DEAD", "WEB: logged_in=0");
    expect(requests.some((r) => r.method === "PATCH" && r.url.endsWith("/api/youtube/vr/vr-key-1"))).toBe(true);
    const cookiePatch = requests.find(
      (r) => r.method === "PATCH" && r.url.endsWith("/api/youtube/cookie/cookie-key-1"),
    );
    expect(cookiePatch?.body).toMatchObject({ cookie_expired: true });
  });

  test("shared youtube provider ignores cookie_expired cookies while keeping OAuth tokens", async () => {
    process.env.KEYS_API_URL = "http://keys.local";
    process.env.KEYS_API_TOKEN = "secret";
    process.env.KEYS_API_PROVIDER = "youtube";

    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/api/youtube/tv") || url.endsWith("/api/youtube/vr") || url.endsWith("/api/youtube/cookie")) {
        return new Response(JSON.stringify({ error: "no_working_keys" }), { status: 503 });
      }
      if (url === "http://keys.local/api/youtube") {
        return new Response(
          JSON.stringify({
            id: "combined-1",
            name: "combined",
            cookie_expired: true,
            secrets: {
              client: "tv",
              access_token: "tv-still-live",
              access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
              cookie: "SID=dead",
              cookie_expired: "true",
            },
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const tvLease = await getYoutubeAuth("TV");
    expect(tvLease?.authorization).toBe("Bearer tv-still-live");
    expect(tvLease?.cookie).toBeUndefined();
    expect(await getYoutubeAuth("COOKIE")).toBeNull();
  });

  test("shared youtube keys-api provider routes by client field without cross-contaminating", async () => {
    process.env.KEYS_API_URL = "http://keys.local";
    process.env.KEYS_API_TOKEN = "secret";
    process.env.KEYS_API_PROVIDER = "youtube";

    let patchCalls = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (init?.method === "PATCH") patchCalls += 1;
      if (url.endsWith("/api/youtube/tv") || url.endsWith("/api/youtube/vr") || url.endsWith("/api/youtube/cookie")) {
        return new Response(JSON.stringify({ error: "no_working_keys" }), { status: 503 });
      }
      if (url === "http://keys.local/api/youtube") {
        return new Response(
          JSON.stringify({
            id: "vr-tagged-key",
            name: "vr-tagged",
            secrets: {
              client: "vr",
              access_token: "vr-only-access",
              access_token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const vrLease = await getYoutubeAuth("VR");
    expect(vrLease?.authorization).toBe("Bearer vr-only-access");
    expect(await getYoutubeAuth("TV")).toBeNull();
    expect(patchCalls).toBe(0);
  });

  test("POST /oauth/vr/token and ANDROID_VR playback attach VR Bearer token", async () => {
    delete process.env.KEYS_API_URL;
    delete process.env.KEYS_API_TOKEN;
    delete process.env.YT_REFRESH_TOKEN;
    delete process.env.YT_VR_REFRESH_TOKEN;

    const app = createApp();
    const seen: Array<{ url: string; headers: Headers; body: any }> = [];

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ url, headers, body });

      if (url === "https://www.youtube.com/o/oauth2/token") {
        return new Response(
          JSON.stringify({
            access_token: "vr-bearer-xyz",
            refresh_token: "vr-rt-xyz",
            expires_in: 3600,
            token_type: "Bearer",
          }),
        );
      }
      if (url.includes("/youtubei/v1/player")) {
        return new Response(
          JSON.stringify({
            playabilityStatus: { status: "OK" },
            streamingData: {
              adaptiveFormats: [
                {
                  itag: 251,
                  mimeType: 'audio/webm; codecs="opus"',
                  bitrate: 128000,
                  url: "https://example.googlevideo.com/videoplayback?expire=9999999999&n=native-n-param",
                },
              ],
            },
          }),
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const tokenRes = await app.request("/oauth/vr/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "vr-rt-xyz" }),
    });
    expect(tokenRes.status).toBe(200);
    expect(await tokenRes.json()).toMatchObject({ client: "VR", refreshToken: "vr-rt-xyz" });

    const vrStatusRes = await app.request("/oauth/vr/status");
    expect(await vrStatusRes.json()).toMatchObject({ configured: true, hasRefreshToken: true });

    updateClientsConfig({ clients: { ANDROID_VR: { enabled: true } } }, false);
    const stream = await resolvePlayableStream("dQw4w9WgXcQ", { clientId: "ANDROID_VR" });
    expect(stream.client).toBe("ANDROID_VR");
    expect(stream.format).toBe("direct");
    expect(stream.url).toContain("n=native-n-param");

    const playerReq = seen.find((s) => s.url.includes("/youtubei/v1/player"));
    expect(playerReq).toBeDefined();
    expect(playerReq!.headers.get("authorization")).toBe("Bearer vr-bearer-xyz");
    expect(playerReq!.headers.get("x-youtube-client-name")).toBe("28");
    expect(playerReq!.headers.get("x-youtube-client-version")).toBe("1.64.34");
    expect(playerReq!.body.context.client.deviceModel).toBe("A8110");
  });
});
