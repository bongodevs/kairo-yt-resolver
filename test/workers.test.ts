import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { MessageChannel } from "node:worker_threads";
import { resetAuthStateForTest } from "../src/auth/youtubeAuth.ts";
import { join } from "node:path";
import { createApp } from "../src/api/app.ts";
import { getClientsConfig, setClientsConfig } from "../src/innertube/clients/config.ts";
import { WorkerPool } from "../src/workers/pool.ts";

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Worker pool did not reach expected state");
    await Bun.sleep(10);
  }
}

test("balances requests, bounds the queue, and keeps control routes responsive", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-workers-"));
  const original = process.env.YT_CACHE_DIR;
  const originalConfig = getClientsConfig();
  process.env.YT_CACHE_DIR = root;
  const pool = new WorkerPool({ size: 2, concurrency: 1, queueSize: 1, apiToken: "test", warmup: false });
  const app = createApp({ pool, apiToken: "test" });
  const request = (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { Authorization: "Bearer test", ...init.headers } });
  try {
    await until(() => pool.status().ready === 2);
    expect((await app.request("/v1/resolve")).status).toBe(401);
    const [one, two] = await Promise.all([request("/v1/resolve"), request("/v1/stream")]);
    expect(pool.status().workers.map((worker) => worker.active)).toEqual([1, 1]);
    const queued = request("/v1/resolve");
    await until(() => pool.status().queued === 1);
    expect((await request("/v1/resolve")).status).toBe(503);
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect((await health.json()).workers.ready).toBe(2);
    expect(await one.json()).toEqual({ loadType: "empty" });
    expect(two.status).toBe(400);
    await two.body?.cancel();
    expect(await (await queued).json()).toEqual({ loadType: "empty" });
    await until(() => pool.status().active === 0);

    const held = await Promise.all([request("/v1/resolve"), request("/v1/resolve")]);
    const abort = new AbortController();
    const canceled = request("/v1/resolve", { signal: abort.signal });
    await until(() => pool.status().queued === 1);
    abort.abort();
    expect((await canceled).status).toBe(499);
    await Promise.all(held.map((response) => response.body?.cancel()));
    await until(() => pool.status().active === 0);

    const patch = await request("/v1/clients", { method: "PATCH", body: JSON.stringify({ clients: [{ id: "ANDROID_VR", enabled: false }] }), headers: { "Content-Type": "application/json" } });
    expect(patch.status).toBe(200);
    const disabled = await request("/v1/sabr?id=abcdefghijk&client=ANDROID_VR");
    expect(disabled.status).toBe(400);
    expect((await disabled.json()).message).toContain("playback is disabled");
    const live = await request("/v1/live?id=abcdefghijk&client=ANDROID_VR");
    expect(live.status).toBe(400);
    expect((await live.json()).message).toContain("playback is disabled");

    const invalidated = await request("/invalidate_caches", { method: "POST" });
    expect(await invalidated.json()).toEqual({ ok: true });
    const invalidBody = await request("/decrypt_signature", { method: "POST", body: JSON.stringify({ n_param: "test" }), headers: { "Content-Type": "application/json" } });
    expect(invalidBody.status).toBe(400);
    expect(await invalidBody.json()).toEqual({ message: "missing player_url", severity: "common" });

    const plainUrl = await request("/resolve_url", { method: "POST", body: JSON.stringify({ stream_url: "https://example.test/audio?x=1", player_url: "unused" }), headers: { "Content-Type": "application/json" } });
    expect(await plainUrl.json()).toEqual({ resolved_url: "https://example.test/audio?x=1" });
    expect((await request("/v1/resolve", { method: "HEAD" })).body).toBeNull();
    await until(() => pool.status().active === 0);

    const beforeExit = await Promise.all([request("/v1/resolve"), request("/v1/resolve")]);
    await pool["slots"][0]!.worker.terminate();
    const results = await Promise.allSettled(beforeExit.map((response) => response.json()));
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await until(() => pool.status().ready === 2);
    expect(await (await request("/v1/resolve")).json()).toEqual({ loadType: "empty" });
  } finally {
    await pool.close();
    setClientsConfig(originalConfig);
    if (original === undefined) delete process.env.YT_CACHE_DIR;
    else process.env.YT_CACHE_DIR = original;
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);


test("worker authentication delegates preserve separate TV, VR, and cookie credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-worker-auth-"));
  const env = ["YT_CACHE_DIR", "KEYS_API_URL", "YT_REFRESH_TOKEN", "YT_VR_REFRESH_TOKEN", "YT_COOKIE"] as const;
  const original = env.map((key) => process.env[key]);
  const originalFetch = globalThis.fetch;
  resetAuthStateForTest();
  process.env.YT_CACHE_DIR = root;
  process.env.KEYS_API_URL = "";
  process.env.YT_REFRESH_TOKEN = "";
  process.env.YT_VR_REFRESH_TOKEN = "";
  process.env.YT_COOKIE = "test-cookie";
  globalThis.fetch = (async () => new Response(JSON.stringify({
    access_token: "vr-access-token", refresh_token: "vr-refresh-token", expires_in: 3600,
  }), { status: 200 })) as typeof fetch;
  const pool = new WorkerPool({ size: 1, concurrency: 1, queueSize: 1, warmup: false });
  const app = createApp({ pool });
  try {
    const login = await app.request("/oauth/vr/token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: "vr-refresh-token" }),
    });
    expect(login.status).toBe(200);
    const auth = async (target: "TV" | "VR" | "COOKIE") => {
      const { port1, port2 } = new MessageChannel();
      const reply = new Promise<any>((resolve) => port1.once("message", resolve));
      await pool["handleRpc"]({ type: "auth", port: port2, target, forceRefresh: false });
      const value = await reply;
      port1.close();
      return value;
    };
    const vr = await auth("VR");
    expect(vr.value.lease.authorization).toBe("Bearer vr-access-token");
    expect(vr.value.lease.oauthClient).toBe("VR");
    expect(vr.auth).toEqual({ configured: true, TV: false, VR: true, COOKIE: true });
    expect((await auth("TV")).value).toBeNull();
    expect((await auth("COOKIE")).value.lease.cookie).toBe("test-cookie");
  } finally {
    await pool.close();
    globalThis.fetch = originalFetch;
    for (const [i, key] of env.entries()) {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    }
    resetAuthStateForTest();
    await rm(root, { recursive: true, force: true });
  }
});

test("dedicated PoToken workers deduplicate, isolate minting, invalidate and recover after a deadline", async () => {
  const root = await mkdtemp(join(tmpdir(), "kairo-pot-workers-"));
  const cache = process.env.YT_CACHE_DIR;
  const webpo = process.env.WEBPO_URL;
  process.env.YT_CACHE_DIR = root;
  process.env.WEBPO_URL = "data:application/json," + encodeURIComponent(JSON.stringify({ poToken: "test-pot", visitorData: "test-visitor" }));
  const potPool = new WorkerPool({ size: 1, concurrency: 1, queueSize: 1, potTimeoutMs: 1000, warmup: false });
  const pool = new WorkerPool({ size: 1, concurrency: 1, queueSize: 1, potPool, warmup: false });
  const app = createApp({ pool });
  try {
    await until(() => pool.status().ready === 1 && potPool.status().ready === 1);
    const first = potPool.mint({});
    expect(potPool.mint({})).toBe(first);
    const minted = await first;
    expect(minted?.poToken).toBe("test-pot");
    expect(await potPool.mint({})).toBe(minted);
    expect(pool.cacheStats().pot).toBe(1);

    const direct = await app.request("/token");
    expect((await direct.json()).poToken).toBe("test-pot");
    const delegated = await pool.fetch(new Request("http://localhost/generate"));
    expect((await delegated.json()).poToken).toBe("test-pot");
    expect(pool.status().active).toBe(0);
    expect((await (await app.request("/health")).json()).potWorkers.ready).toBe(1);
    expect((await app.request("/invalidate_it", { method: "POST" })).status).toBe(200);
    expect(pool.cacheStats().pot).toBe(0);

    const held = await potPool.fetch(new Request("http://pot.internal/mint", { method: "POST", body: "{}" }));
    const overloaded = await app.request("/token?refresh=1");
    expect(overloaded.status).toBe(503);
    await until(() => potPool.status().ready === 0);
    await expect(held.json()).rejects.toThrow("PoToken generation timed out");
    await until(() => potPool.status().ready === 1);
    expect((await potPool.mint({}))?.poToken).toBe("test-pot");
  } finally {
    await pool.close();
    if (cache === undefined) delete process.env.YT_CACHE_DIR;
    else process.env.YT_CACHE_DIR = cache;
    if (webpo === undefined) delete process.env.WEBPO_URL;
    else process.env.WEBPO_URL = webpo;
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
