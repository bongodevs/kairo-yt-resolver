import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { ResolverError } from "../src/types.ts";
import { ScriptDiskCache } from "../src/cipher/scriptStore.ts";
import { normalizePlayerUrl, SolverService } from "../src/cipher/solverService.ts";

const roots: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp("/tmp/opencode/kairo-cipher-test-");
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const TEST_ENV = {
  SOLVER_CACHE_SIZE: "10",
  PREPROCESSED_CACHE_SIZE: "10",
  STS_CACHE_SIZE: "10",
};

describe("player URL normalization", () => {
  test("accepts full URLs, paths and player ids", () => {
    expect(normalizePlayerUrl(" https://www.youtube.com/s/player/a/base.js ")).toBe(
      "https://www.youtube.com/s/player/a/base.js",
    );
    expect(normalizePlayerUrl("http://example.test/player.js")).toBe(
      "http://example.test/player.js",
    );
    expect(normalizePlayerUrl("/s/player/abc/base.js")).toBe(
      "https://www.youtube.com/s/player/abc/base.js",
    );
    expect(normalizePlayerUrl("abc")).toBe(
      "https://www.youtube.com/s/player/abc/player_ias.vflset/en_US/base.js",
    );
  });
});

describe("ScriptDiskCache", () => {
  test("stores and reads artifacts per kind", async () => {
    const root = await tempRoot();
    const store = new ScriptDiskCache({ root, env: TEST_ENV });
    await store.initialize();

    await store.write("player", "key1", "script");
    await store.write("preprocessed", "key1", "prepared");
    await store.write("sts", "key1", "12345");

    expect(await store.read("player", "key1")).toBe("script");
    expect(await store.read("preprocessed", "key1")).toBe("prepared");
    expect(await store.read("sts", "key1")).toBe("12345");
    expect(await store.read("player", "missing")).toBeNull();
  });

  test("prunes stale files and caps each directory", async () => {
    const root = await tempRoot();
    const store = new ScriptDiskCache({
      root,
      env: { SOLVER_CACHE_SIZE: "2", PREPROCESSED_CACHE_SIZE: "2", STS_CACHE_SIZE: "2" },
    });
    await store.initialize();
    const dir = store.directory("player");

    await store.write("player", "old", "old");
    await store.write("player", "fresh", "fresh");
    await store.write("player", "newest", "newest");

    const files = (await readdir(dir)).sort();
    expect(files.length).toBe(3);
    const oldTime = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    const middleTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(join(dir, "old.js"), oldTime, oldTime);
    await utimes(join(dir, "fresh.js"), middleTime, middleTime);
    await store.prune();

    expect(await store.read("player", "old")).toBeNull();
    expect(await store.read("player", "fresh")).toBe("fresh");
    expect(await store.read("player", "newest")).toBe("newest");
  });
});

describe("SolverService", () => {
  test("discovers, caches and persists a solver", async () => {
    const root = await tempRoot();
    const scripts = new Map<string, string>([
      [
        "https://www.youtube.com/embed/",
        '<script>var cfg = {"jsUrl":"/s/player/abc/player_ias.vflset/en_US/base.js"};</script>',
      ],
      [
        "https://www.youtube.com/s/player/abc/player_ias.vflset/en_US/base.js",
        'var signatureTimestamp = 12345; var helper = "ok";',
      ],
    ]);
    const requested: string[] = [];
    const fetchMock = async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      const body = scripts.get(url);
      return body === undefined
        ? new Response("missing", { status: 404 })
        : new Response(body, { status: 200 });
    };
    let preprocessCount = 0;
    let extractCount = 0;
    const service = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: fetchMock,
      preprocess: (source) => {
        preprocessCount++;
        return `prepared:${source}`;
      },
      extract: (prepared) => {
        extractCount++;
        expect(prepared).toContain("prepared:");
        return {
          sig: (value) => `sig:${value}`,
          n: (value) => `n:${value}`,
        };
      },
      now: () => 1_000_000,
    });

    await service.initialize();
    const first = await service.getPlayerSolver();
    expect(first.playerUrl).toBe(
      "https://www.youtube.com/s/player/abc/player_ias.vflset/en_US/base.js",
    );
    expect(first.sts).toBe("12345");
    expect(first.sig?.("x")).toBe("sig:x");
    expect(first.n?.("y")).toBe("n:y");
    expect(requested).toEqual([
      "https://www.youtube.com/embed/",
      "https://www.youtube.com/s/player/abc/player_ias.vflset/en_US/base.js",
    ]);
    expect(preprocessCount).toBe(1);
    expect(extractCount).toBe(1);
    expect(service.stats()).toEqual({ solver: 1, preprocessed: 1, sts: 1 });

    const second = await service.getPlayerSolver();
    expect(second).toBe(first);
    expect(requested.length).toBe(2);
    expect(preprocessCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 20));

    const persistedRequests: string[] = [];
    const reloaded = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async (input) => {
        persistedRequests.push(String(input));
        return new Response("offline", { status: 503 });
      },
      preprocess: () => {
        throw new Error("should use persisted prepared script");
      },
      extract: () => ({ sig: (v) => v, n: (v) => v }),
      now: () => 1_000_000,
    });
    const fromDisk = await reloaded.getPlayerSolver(first.playerUrl);
    expect(fromDisk.sts).toBe("12345");
    expect(persistedRequests).toEqual([]);
  });

  test("deduplicates concurrent loads and caches default URL metadata", async () => {
    const root = await tempRoot();
    let embedFetches = 0;
    let scriptFetches = 0;
    let releaseScript!: () => void;
    const scriptGate = new Promise<void>((resolve) => {
      releaseScript = resolve;
    });
    const service = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/embed/")) {
          embedFetches++;
          return new Response('"jsUrl":"/s/player/abc/base.js"');
        }
        scriptFetches++;
        await scriptGate;
        return new Response("signatureTimestamp: 54321");
      },
      preprocess: (source) => source,
      extract: () => ({ sig: (v) => `S${v}`, n: (v) => `N${v}` }),
      now: () => 5000,
    });

    const serviceRequest1 = service.getPlayerSolver();
    const serviceRequest2 = service.getPlayerSolver();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(embedFetches).toBe(1);
    expect(scriptFetches).toBe(1);
    releaseScript();
    const [a, b] = await Promise.all([serviceRequest1, serviceRequest2]);
    expect(a).toBe(b);
    expect(a.sts).toBe("54321");

    await service.getDefaultPlayerUrl();
    expect(embedFetches).toBe(1);
  });

  test("resolves and decrypts signatures with the extracted solvers", async () => {
    const root = await tempRoot();
    const service = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () =>
        new Response("signatureTimestamp = 99999; noop;", { status: 200 }),
      preprocess: (source) => source,
      extract: () => ({
        sig: (value) => `decoded-${value}`,
        n: (value) => `challenge-${value}`,
      }),
      now: () => 1000,
    });
    const playerUrl = "https://www.youtube.com/s/player/p/base.js";

    const decrypted = await service.decryptSignature({
      playerUrl,
      encryptedSignature: "abc",
      nParam: "xyz",
    });
    expect(decrypted).toEqual({
      decryptedSignature: "decoded-abc",
      decryptedN: "challenge-xyz",
    });

    const resolved = await service.resolvePlaybackUrl({
      streamUrl: "https://cdn.example/video?n=xyz&file=1",
      playerUrl,
      encryptedSignature: "abc",
    });
    const parsed = new URL(resolved);
    expect(parsed.searchParams.get("sig")).toBe("decoded-abc");
    expect(parsed.searchParams.get("n")).toBe("challenge-xyz");
    expect(parsed.searchParams.get("file")).toBe("1");

    const unchanged = await service.resolvePlaybackUrl({
      streamUrl: "https://cdn.example/video?file=1",
      playerUrl: "https://www.youtube.com/s/player/not-fetched/base.js",
    });
    expect(unchanged).toBe("https://cdn.example/video?file=1");

    const customKey = await service.resolvePlaybackUrl({
      streamUrl: "https://cdn.example/video",
      playerUrl,
      encryptedSignature: "abc",
      signatureKey: " sp ",
    });
    expect(new URL(customKey).searchParams.get("sp")).toBe("decoded-abc");
  });

  test("surfaces fetch and extraction failures as ResolverError", async () => {
    const root = await tempRoot();
    const failingFetch = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () => new Response("unavailable", { status: 503 }),
      preprocess: (source) => source,
      extract: () => ({}),
    });

    let error: unknown;
    try {
      await failingFetch.getPlayerSolver("abc");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResolverError);
    expect((error as ResolverError).status).toBe(502);
    expect((error as ResolverError).severity).toBe("suspicious");

    const missingTimestamp = new SolverService({
      store: new ScriptDiskCache({ root: await tempRoot(), env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () => new Response("playerWithoutTimestamp();", { status: 200 }),
      preprocess: (source) => source,
      extract: () => ({}),
    });
    error = undefined;
    try {
      await missingTimestamp.getPlayerSolver("abc");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResolverError);
    expect((error as ResolverError).status).toBe(502);
    expect((error as ResolverError).severity).toBe("suspicious");

    const htmlScript = new SolverService({
      store: new ScriptDiskCache({ root: await tempRoot(), env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () => new Response("<html>not a script</html>", { status: 200 }),
      preprocess: (source) => source,
      extract: () => ({}),
    });
    error = undefined;
    try {
      await htmlScript.getPlayerSolver("abc");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResolverError);
    expect((error as ResolverError).status).toBe(502);
  });

  test("reports missing solvers with 500 fault errors", async () => {
    const root = await tempRoot();
    const service = new SolverService({
      store: new ScriptDiskCache({ root, env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () => new Response("signatureTimestamp: 44444;", { status: 200 }),
      preprocess: (source) => source,
      extract: () => ({ sig: null, n: null }),
    });
    const playerUrl = "https://www.youtube.com/s/player/missing/base.js";

    for (const call of [
      () => service.decryptSignature({ playerUrl, encryptedSignature: "s" }),
      () => service.decryptSignature({ playerUrl, nParam: "n" }),
      () => service.resolvePlaybackUrl({ streamUrl: "https://cdn.example/v", playerUrl, encryptedSignature: "s" }),
    ]) {
      let error: unknown;
      try {
        await call();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ResolverError);
      expect((error as ResolverError).status).toBe(500);
      expect((error as ResolverError).severity).toBe("fault");
    }

    const resolved = await service.resolvePlaybackUrl({
      streamUrl: "https://cdn.example/v?n=keep",
      playerUrl,
    });
    expect(new URL(resolved).searchParams.get("n")).toBe("keep");
  });

  test("validates embed responses", async () => {
    const service = new SolverService({
      store: new ScriptDiskCache({ root: await tempRoot(), env: TEST_ENV }),
      env: TEST_ENV,
      fetch: async () => new Response("no player link", { status: 200 }),
      preprocess: (source) => source,
      extract: () => ({}),
    });
    let error: unknown;
    try {
      await service.getDefaultPlayerUrl();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResolverError);
    expect((error as ResolverError).status).toBe(502);
    expect((error as ResolverError).severity).toBe("suspicious");
  });
});
