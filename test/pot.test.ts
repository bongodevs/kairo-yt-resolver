import { describe, expect, test } from "bun:test";
import {
  acquireChallenge,
  clearYoutubeConfig,
  fetchHomeChallenge,
  fetchWaaChallenge,
  normalizeChallenge,
  readAttestation,
  readYoutubeConfig,
} from "../src/pot/challenge.ts";
import type { ActiveMinter } from "../src/pot/minter.ts";
import {
  cacheKey,
  PoTokenService,
  reuseWindowMs,
} from "../src/pot/manager.ts";
import {
  isSessionBound,
  mintColdStartToken,
  visitorIdFrom,
} from "../src/pot/binding.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeMinter(
  visitorData: string,
  options: {
    expiresAt?: number;
    mintThreshold?: number;
    source?: string;
    attested?: boolean;
    mint?: (binding: string) => Promise<string> | string;
  } = {},
) {
  let shutdowns = 0;
  const minted: string[] = [];
  const active: ActiveMinter = {
    expiresAt: options.expiresAt ?? 10_000_000,
    minter: {
      mintAsWebsafeString: async (binding: string) => {
        minted.push(binding);
        return options.mint ? await options.mint(binding) : `token:${binding}`;
      },
    },
    botguard: {
      shutdown: async () => {
        shutdowns += 1;
      },
    },
    activeMints: 0,
    retired: false,
    visitorData,
    source: options.source ?? "home",
    attested: options.attested ?? true,
    mintCount: 0,
    mintThreshold: options.mintThreshold ?? 100,
  };
  return {
    active,
    minted,
    get shutdowns() {
      return shutdowns;
    },
  };
}

describe("YouTube page decoding", () => {
  test("collects object and key/value ytcfg assignments", () => {
    const html = `
      <script>
        ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"visitorData":"visitor-1"}},"GL":"US"});
        ytcfg.set("INNERTUBE_API_KEY", "key-1");
        ytcfg.set('LOOSE', {'a': 1, b: true,});
      </script>
    `;
    const config = readYoutubeConfig(html);
    expect(config.VISITOR_DATA).toBeUndefined();
    expect((config.INNERTUBE_CONTEXT as any).client.visitorData).toBe("visitor-1");
    expect(config.GL).toBe("US");
    expect(config.INNERTUBE_API_KEY).toBe("key-1");
    expect(config.LOOSE).toEqual({ a: 1, b: true });
  });

  test("extracts challenge and EACR data from ytAtN", () => {
    const html = `<script>window.ytAtN({"R":{"bgChallenge":{"program":"prog-1","globalName":"global-1","interpreterJavascript":{"privateDoNotAccessOrElseSafeScriptWrappedValue":"vm();"}}},"T":"eacr-1"});</script>`;
    expect(readAttestation(html)).toMatchObject({
      eacrToken: "eacr-1",
      bgChallenge: {
        program: "prog-1",
        globalName: "global-1",
      },
    });
  });

  test("extracts data from initialAttestationDataJson and ytAtR strings", () => {
    const initial = `<script>var initialAttestationDataJson = {"R":{"bgChallenge":{"program":"p","globalName":"g"}},"T":"t"};</script>`;
    expect(readAttestation(initial)).toMatchObject({
      eacrToken: "t",
      bgChallenge: { program: "p", globalName: "g" },
    });

    const payload = JSON.stringify({
      R: {
        bgChallenge: {
          program: "string-program",
          globalName: "string-global",
          interpreterUrl: {
            privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "//example.test/vm.js",
          },
        },
      },
      T: "string-eacr",
    });
    const escaped = payload.replaceAll('"', '\\"');
    const viaString = `<script>window.ytAtR = "${escaped}";</script>`;
    expect(readAttestation(viaString)).toMatchObject({
      eacrToken: "string-eacr",
      bgChallenge: { program: "string-program", globalName: "string-global" },
    });

    const viaObject = `<script>window.ytAtR = {"R":{"bgChallenge":{"program":"obj-p","globalName":"obj-g"}}};</script>`;
    expect(readAttestation(viaObject).bgChallenge).toMatchObject({
      program: "obj-p",
      globalName: "obj-g",
    });
    expect(readAttestation("<html>nothing here</html>")).toEqual({});
  });

  test("normalizes challenge shapes and fills defaults", () => {
    expect(normalizeChallenge(undefined)).toBeUndefined();
    expect(normalizeChallenge({ program: "p" })).toBeUndefined();
    expect(normalizeChallenge({ program: "p", globalName: "g" })).toEqual({
      messageId: "",
      program: "p",
      globalName: "g",
      interpreterHash: "",
      interpreterJavascript: {
        privateDoNotAccessOrElseSafeScriptWrappedValue: "",
      },
      interpreterUrl: {
        privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "",
      },
      clientExperimentsStateBlob: "",
    });

    const normalized = normalizeChallenge({
      messageId: "mid",
      program: "p",
      globalName: "g",
      interpreterHash: "hash",
      clientExperimentsStateBlob: "blob",
      interpreterJavascript: {
        privateDoNotAccessOrElseSafeScriptWrappedValue: "inline",
        privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "https://interp",
      },
    });
    expect(normalized?.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue).toBe(
      "inline",
    );
    expect(normalized?.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue).toBe(
      "https://interp",
    );
  });
});

describe("challenge acquisition", () => {
  test("reads home page challenge, visitor data and sets runtime config", async () => {
    const html = `
      ytcfg.set({"VISITOR_DATA":"home-visitor","INNERTUBE_CONTEXT":{"client":{"visitorData":"ctx-visitor"}}});
      window.ytAtN({"R":{"bgChallenge":{"program":"home-prog","globalName":"home-global","interpreterJavascript":{"privateDoNotAccessOrElseSafeScriptWrappedValue":"vm();"}}},"T":"home-eacr"});
    `;
    const result = await fetchHomeChallenge(async (input) => {
      expect(String(input)).toBe("https://www.youtube.com");
      return new Response(html, { status: 200 });
    });
    expect(result.source).toBe("home");
    expect(result.visitorData).toBe("home-visitor");
    expect(result.eacrToken).toBe("home-eacr");
    expect(result.challenge?.program).toBe("home-prog");
    expect(
      (globalThis as unknown as { yt?: { config_?: Record<string, unknown> } }).yt?.config_
        ?.VISITOR_DATA,
    ).toBe("home-visitor");
    clearYoutubeConfig();
    expect((globalThis as { yt?: unknown }).yt).toBeUndefined();
  });

  test("rejects failed home page fetches", async () => {
    await expect(
      fetchHomeChallenge(async () => new Response("denied", { status: 403 })),
    ).rejects.toThrow("youtube.com returned HTTP 403");
  });

  test("falls through to att/get with EACR token from home page", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const seenVisitors: string[] = [];
    const result = await acquireChallenge(
      async (input, init) => {
        const url = String(input);
        calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (url === "https://www.youtube.com") {
          return new Response(
            `ytcfg.set({"VISITOR_DATA":"home-visitor"}); window.ytAtN({"T":"eacr-token"});`,
          );
        }
        if (url.includes("/att/get")) {
          return new Response(
            JSON.stringify({
              bgChallenge: {
                program: "att-prog",
                globalName: "att-global",
                interpreterJavascript: {
                  privateDoNotAccessOrElseSafeScriptWrappedValue: "vm();",
                },
              },
            }),
          );
        }
        throw new Error(`unexpected URL ${url}`);
      },
      "requested-visitor",
      (visitor) => seenVisitors.push(visitor),
    );

    expect(seenVisitors).toEqual(["home-visitor"]);
    expect(result.source).toBe("att_eacr");
    expect(result.challenge.program).toBe("att-prog");
    expect(calls.length).toBe(2);
    expect(calls[1].url).toContain("/att/get");
    expect(calls[1].body).toMatchObject({
      context: { client: { visitorData: "requested-visitor" } },
      eacrToken: "eacr-token",
    });
  });

  test("reports errors when all challenge sources fail", async () => {
    await expect(
      acquireChallenge(
        async (input) => {
          const url = String(input);
          if (url === "https://www.youtube.com") {
            return new Response("home failure", { status: 500 });
          }
          if (url.includes("/att/get")) {
            return new Response("att failure", { status: 500 });
          }
          if (url.includes("tv_config")) {
            return new Response("tv failure", { status: 500 });
          }
          return new Response("waa failure", { status: 500 });
        },
        "v",
      ),
    ).rejects.toThrow(/Failed to fetch challenge|returned HTTP/i);
  });

  test("fetches WAA challenge through the BotGuard helper", async () => {
    const originalFetch = globalThis.fetch;
    let called = 0;
    const result = await fetchWaaChallenge(async (input) => {
      called++;
      expect(String(input)).toContain("Waa/Create");
      return new Response(
        JSON.stringify([
          [
            "message-id",
            ["vm();"],
            ["//example.test/interpreter.js"],
            "hash",
            "waa-prog",
            "waa-global",
            null,
            "blob",
          ],
        ]),
      );
    });
    expect(called).toBe(1);
    expect(result?.source).toBe("waa");
    expect(result?.challenge.program).toBe("waa-prog");
    expect(result?.challenge.globalName).toBe("waa-global");
    expect(globalThis.fetch).toBe(originalFetch);
  });
});

describe("binding and cache keys", () => {
  test("classifies session-bound clients", () => {
    expect(isSessionBound("ANDROID")).toBe(true);
    expect(isSessionBound("android_music")).toBe(true);
    expect(isSessionBound("IOS")).toBe(true);
    expect(isSessionBound("TVHTML5")).toBe(true);
    expect(isSessionBound("TVHTML5_SIMPLY")).toBe(true);
    expect(isSessionBound("WEB_EMBEDDED_PLAYER")).toBe(true);
    expect(isSessionBound("WEB")).toBe(false);
    expect(isSessionBound(undefined)).toBe(false);
  });

  test("extracts visitor ids and mints cold-start tokens", () => {
    const bytes = new Uint8Array([0x0a, 5, ...new TextEncoder().encode("abcde")]);
    const visitorData = Buffer.from(bytes).toString("base64url");
    expect(visitorIdFrom(visitorData)).toBe("abcde");
    expect(mintColdStartToken(visitorData)).toBeString();
    expect(visitorIdFrom("not-a-valid-protobuf")).toBeUndefined();
    expect(visitorIdFrom("")).toBeUndefined();
  });

  test("builds cache keys and reuse windows from request scope", () => {
    expect(cacheKey({ visitorData: "v" })).toBe("v|-");
    expect(cacheKey({ visitorData: "v", videoId: "vid", client: "WEB" })).toBe("v|vid");
    expect(cacheKey({ visitorData: "v", videoId: "vid", client: "ANDROID" })).toBe(
      "v|session",
    );
    expect(cacheKey({ visitorData: "v", contentBinding: "bound" })).toBe(
      "v|bound:bound",
    );
    expect(reuseWindowMs({})).toBe(35 * 60 * 1000);
    expect(reuseWindowMs({ videoId: "vid", client: "ANDROID" })).toBe(35 * 60 * 1000);
    expect(reuseWindowMs({ videoId: "vid", client: "WEB" })).toBe(5 * 60 * 1000);
    expect(reuseWindowMs({ contentBinding: "bound" })).toBe(5 * 60 * 1000);
  });
});

describe("PoTokenService local minting", () => {
  test("mints visitor and video tokens, reuses cache and minter", async () => {
    let clock = 10_000;
    let created = 0;
    const fake = fakeMinter("", { expiresAt: 10_000_000 });
    const service = new PoTokenService({
      env: { POT_CACHE_SIZE: "10" },
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async () => {
        throw new Error("network should not be used");
      },
      createMinter: async (visitorData) => {
        created++;
        fake.active.visitorData = visitorData;
        return fake.active;
      },
    });

    const first = await service.generate({ visitorData: "v1", videoId: "vid1", client: "WEB" });
    expect(first).toEqual({
      visitorData: "v1",
      visitorDataToken: "token:v1",
      poToken: "token:vid1",
      videoIdToken: "token:vid1",
      contentBinding: "vid1",
      coldStartToken: undefined,
      generatedAt: 10_000,
      expiresAt: 10_000_000,
      source: "local-botguard",
      attested: true,
    });
    expect(fake.minted).toEqual(["v1", "vid1"]);
    expect(fake.active.mintCount).toBe(2);
    expect(fake.active.activeMints).toBe(0);
    expect(created).toBe(1);
    expect(service.cacheSize).toBe(1);

    const cached = await service.generate({ visitorData: "v1", videoId: "vid1", client: "WEB" });
    expect(cached).toBe(first);
    expect(created).toBe(1);
    expect(fake.minted.length).toBe(2);

    clock = 10_000 + 5 * 60 * 1000;
    const renewed = await service.generate({ visitorData: "v1", videoId: "vid1", client: "WEB" });
    expect(renewed).not.toBe(first);
    expect(renewed?.generatedAt).toBe(clock);
    expect(created).toBe(1);
    expect(fake.minted.length).toBe(4);
    expect(fake.active.mintCount).toBe(4);
  });

  test("reuses the visitor token for session-bound clients and honors explicit bindings", async () => {
    const first = fakeMinter("");
    const service = new PoTokenService({
      env: { POT_CACHE_SIZE: "10" },
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async (visitorData) => {
        first.active.visitorData = visitorData;
        return first.active;
      },
    });
    const session = await service.generate({ visitorData: "v", videoId: "vid", client: "ANDROID" });
    expect(first.minted).toEqual(["v"]);
    expect(session).toMatchObject({
      contentBinding: "v",
      visitorDataToken: "token:v",
      videoIdToken: "token:v",
      poToken: "token:v",
    });
    expect(first.active.mintCount).toBe(2);

    const custom = await service.generate({
      visitorData: "v2",
      videoId: "vid",
      client: "WEB",
      contentBinding: "custom-binding",
    });
    expect(first.minted).toEqual(["v", "v2", "custom-binding"]);
    expect(custom).toMatchObject({
      contentBinding: "custom-binding",
      poToken: "token:custom-binding",
      videoIdToken: "token:custom-binding",
    });
  });

  test("fetches and caches visitor data when omitted", async () => {
    const fake = fakeMinter("");
    let fetchCalls = 0;
    const service = new PoTokenService({
      env: {},
      now: () => 5000,
      prepareRuntime: () => {},
      fetch: async (input) => {
        fetchCalls++;
        expect(String(input)).toContain("/youtubei/v1/visitor_id");
        return new Response(JSON.stringify({ responseContext: { visitorData: "fresh-v" } }));
      },
      createMinter: async (visitorData) => {
        fake.active.visitorData = visitorData;
        return fake.active;
      },
    });
    const first = await service.generate({ videoId: "v1", client: "WEB" });
    expect(first?.visitorData).toBe("fresh-v");
    expect(fake.minted).toEqual(["fresh-v", "v1"]);
    await service.generate({ videoId: "v2", client: "WEB" });
    expect(fetchCalls).toBe(1);
    expect(fake.minted).toEqual(["fresh-v", "v1", "fresh-v", "v2"]);
  });

  test("deduplicates concurrent requests for the same key", async () => {
    let clock = 2000;
    const gate = deferred<string>();
    let mintStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      mintStarted = resolve;
    });
    const fake = fakeMinter("", {
      mint: async (binding) => {
        if (binding === "v") mintStarted();
        return gate.promise;
      },
    });
    let created = 0;
    const service = new PoTokenService({
      env: {},
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => {
        created++;
        return fake.active;
      },
    });

    const first = service.generate({ visitorData: "v" });
    const second = service.generate({ visitorData: "v" });
    await started;
    gate.resolve("minted-token");
    const [a, b] = await Promise.all([first, second]);
    expect(a?.visitorDataToken).toBe("minted-token");
    expect(b?.visitorDataToken).toBe("minted-token");
    expect(a).toBe(b);
    expect(created).toBe(1);
    expect(fake.minted).toEqual(["v"]);
  });

  test("retires minters on refresh and expiry and shuts down only when idle", async () => {
    let clock = 1000;
    const minters: ReturnType<typeof fakeMinter>[] = [];
    const service = new PoTokenService({
      env: {},
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async (visitorData) => {
        const fake = fakeMinter(visitorData, { expiresAt: clock + 1000, mintThreshold: 100 });
        minters.push(fake);
        return fake.active;
      },
    });

    await service.generate({ visitorData: "v" });
    expect(minters.length).toBe(1);
    const first = minters[0];
    expect(first.active.mintCount).toBe(1);
    expect(service.status()).toMatchObject({
      hasMinter: true,
      source: "home",
      attested: true,
      mintCount: 1,
      mintThreshold: 100,
      potCacheSize: 1,
    });

    const refreshed = await service.generate({ visitorData: "v", refresh: true });
    expect(refreshed?.source).toBe("local-botguard");
    expect(minters.length).toBe(2);
    expect(first.active.retired).toBe(true);
    expect(first.shutdowns).toBe(1);
    expect(minters[1].active.retired).toBe(false);

    clock += 2000;
    await service.generate({ visitorData: "v2" });
    expect(minters.length).toBe(3);
    expect(minters[1].active.retired).toBe(true);
    expect(minters[1].shutdowns).toBe(1);
    expect(service.status().hasMinter).toBe(true);
  });

  test("does not shut down a minter while a mint is in flight", async () => {
    let clock = 1000;
    const started = deferred<void>();
    const gate = deferred<string>();
    const fake = fakeMinter("", {
      mint: async () => {
        started.resolve();
        return gate.promise;
      },
    });
    const service = new PoTokenService({
      env: {},
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => fake.active,
    });

    const pending = service.generate({ visitorData: "v" });
    await started.promise;
    expect(fake.active.activeMints).toBe(1);
    service.invalidateMinter();
    expect(fake.active.retired).toBe(true);
    expect(fake.shutdowns).toBe(0);
    expect(service.status().hasMinter).toBe(false);

    gate.resolve("late-token");
    const result = await pending;
    expect(result?.visitorDataToken).toBe("late-token");
    expect(fake.shutdowns).toBe(1);
    expect(fake.active.activeMints).toBe(0);
  });

  test("retries once after PMD:Undefined and returns null on mint failure", async () => {
    let attempts = 0;
    const fake = fakeMinter("v");
    const retryService = new PoTokenService({
      env: {},
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => {
        attempts++;
        if (attempts === 1) throw new Error("PMD:Undefined");
        return fake.active;
      },
    });
    const result = await retryService.generate({ visitorData: "v" });
    expect(result?.visitorDataToken).toBe("token:v");
    expect(attempts).toBe(2);

    let failingAttempts = 0;
    const failing = new PoTokenService({
      env: {},
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => {
        failingAttempts++;
        throw new Error("PMD:Undefined");
      },
    });
    expect(await failing.generate({ visitorData: "v" })).toBeNull();
    expect(failingAttempts).toBe(2);
    expect(failing.cacheSize).toBe(0);

    const throwing = new PoTokenService({
      env: {},
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => {
        throw new Error("hard failure");
      },
    });
    expect(await throwing.generate({ visitorData: "v" })).toBeNull();
    expect(throwing.cacheSize).toBe(0);
  });

  test("invalidates token cache and minter state", async () => {
    const fake = fakeMinter("v");
    const service = new PoTokenService({
      env: {},
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("unexpected", { status: 500 }),
      createMinter: async () => fake.active,
    });
    await service.generate({ visitorData: "v" });
    expect(service.cacheSize).toBe(1);
    service.invalidateCaches();
    expect(service.cacheSize).toBe(0);
    expect(service.status().hasMinter).toBe(true);
    service.invalidateMinter();
    expect(fake.active.retired).toBe(true);
    expect(fake.shutdowns).toBe(1);
    expect(service.status()).toMatchObject({
      hasMinter: false,
      source: null,
      attested: false,
      expiresAt: null,
      mintCount: 0,
      mintThreshold: 0,
      potCacheSize: 0,
      remote: false,
    });
  });
});

describe("PoTokenService remote delegation", () => {
  test("delegates /generate requests, caches visitor data and tokens", async () => {
    let clock = 100_000;
    const calls: Array<{ url: string; body: unknown; auth?: string }> = [];
    const service = new PoTokenService({
      env: {
        WEBPO_URL: "http://webpo.local",
        WEBPO_AUTH: "Bearer remote-secret",
        POT_CACHE_SIZE: "10",
      },
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          body,
          auth: headers.get("authorization") ?? undefined,
        });
        expect(headers.get("content-type")).toBe("application/json");
        if (body.content_binding) {
          return new Response(
            JSON.stringify({
              poToken: `token:${body.content_binding}`,
              contentBinding: body.content_binding,
              ttl: 600,
            }),
          );
        }
        return new Response(
          JSON.stringify({
            poToken: "visitor-token",
            contentBinding: "remote-visitor",
            ttl: 3600,
          }),
        );
      },
    });
    expect(service.status().remote).toBe(true);

    const first = await service.generate({ videoId: "vid1", client: "WEB" });
    expect(first).toMatchObject({
      visitorData: "remote-visitor",
      visitorDataToken: "visitor-token",
      poToken: "token:vid1",
      videoIdToken: "token:vid1",
      contentBinding: "vid1",
      source: "remote",
      attested: true,
      generatedAt: 100_000,
      expiresAt: 100_000 + 570_000,
    });
    expect(calls).toEqual([
      {
        url: "http://webpo.local/generate",
        body: {},
        auth: "Bearer remote-secret",
      },
      {
        url: "http://webpo.local/generate",
        body: { content_binding: "vid1" },
        auth: "Bearer remote-secret",
      },
    ]);
    expect(service.cacheSize).toBe(1);

    const cached = await service.generate({ videoId: "vid1", client: "WEB" });
    expect(cached).toBe(first);
    expect(calls.length).toBe(2);

    clock += 5 * 60 * 1000;
    const secondVideo = await service.generate({ videoId: "vid2", client: "WEB" });
    expect(secondVideo?.visitorData).toBe("remote-visitor");
    expect(secondVideo?.poToken).toBe("token:vid2");
    expect(calls.length).toBe(3);
    expect(calls[2].body).toEqual({ content_binding: "vid2" });

    service.invalidateCaches();
    expect(service.cacheSize).toBe(0);
    clock += 1000;
    await service.generate({ videoId: "vid3", client: "WEB" });
    expect(calls.length).toBe(5);
    expect(calls[3].body).toEqual({});
    expect(calls[4].body).toEqual({ content_binding: "vid3" });
  });

  test("supports query-style remote endpoints and explicit bindings", async () => {
    let clock = 5000;
    const calls: Array<{ url: string; method?: string; auth?: string }> = [];
    const service = new PoTokenService({
      env: {
        WEBPO_URL: "http://webpo.local/get_pot?existing=1",
        WEBPO_AUTH: "raw-auth",
        POT_CACHE_SIZE: "10",
      },
      now: () => clock,
      prepareRuntime: () => {},
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          method: init?.method,
          auth: headers.get("authorization") ?? undefined,
        });
        return new Response(
          JSON.stringify({
            poToken: "visitor-token",
            visitorData: "remote-visitor",
            videoIdToken: "video-token",
          }),
        );
      },
    });

    const bundle = await service.generate({
      visitorData: "v?x",
      videoId: "vid",
      client: "WEB",
      contentBinding: "bound",
    });
    expect(calls.length).toBe(1);
    const url = new URL(calls[0].url);
    expect(calls[0].method).toBeUndefined();
    expect(calls[0].auth).toBe("raw-auth");
    expect(url.origin + url.pathname).toBe("http://webpo.local/get_pot");
    expect(url.searchParams.get("existing")).toBe("1");
    expect(url.searchParams.get("visitorData")).toBe("v?x");
    expect(url.searchParams.get("videoId")).toBe("vid");
    expect(url.searchParams.get("client")).toBe("WEB");
    expect(url.searchParams.get("contentBinding")).toBe("bound");
    expect(bundle).toMatchObject({
      visitorData: "remote-visitor",
      visitorDataToken: "visitor-token",
      videoIdToken: "video-token",
      poToken: "video-token",
      contentBinding: "bound",
      source: "remote",
      attested: true,
      generatedAt: 5000,
      expiresAt: 5000 + 35 * 60 * 1000,
    });
  });

  test("returns null when remote responses fail or are incomplete", async () => {
    const failing = new PoTokenService({
      env: { WEBPO_URL: "http://webpo.local/generate" },
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response("remote failure", { status: 502 }),
    });
    expect(await failing.generate({ videoId: "vid", client: "WEB" })).toBeNull();
    expect(failing.cacheSize).toBe(0);

    const incomplete = new PoTokenService({
      env: { WEBPO_URL: "http://webpo.local/generate" },
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response(JSON.stringify({ ok: true })),
    });
    expect(await incomplete.generate({ videoId: "vid", client: "WEB" })).toBeNull();
    expect(incomplete.cacheSize).toBe(0);

    const getIncomplete = new PoTokenService({
      env: { WEBPO_URL: "http://webpo.local/token" },
      now: () => 1000,
      prepareRuntime: () => {},
      fetch: async () => new Response(JSON.stringify({ poToken: "only-token" })),
    });
    expect(await getIncomplete.generate({ videoId: "vid", client: "WEB" })).toBeNull();
  });
});
