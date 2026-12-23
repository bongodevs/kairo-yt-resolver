import { describe, expect, test } from "bun:test";
import { BoundedCache } from "../src/cache/bounded.ts";
import { TokenCache } from "../src/pot/cache.ts";

describe("BoundedCache", () => {
  test("evicts the least recently used entry", () => {
    const cache = new BoundedCache<number>("test", 2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
    expect(cache.size).toBe(2);
  });

  test("overwriting an entry keeps other entries", () => {
    const cache = new BoundedCache<number>("test", 2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 10);

    expect(cache.get("a")).toBe(10);
    expect(cache.get("b")).toBe(2);
    expect(cache.size).toBe(2);
  });

  test("prunes expired entries lazily and on write", () => {
    let clock = 100;
    const cache = new BoundedCache<{ value: number; expiresAt: number }>("test", 10, {
      expiresAt: (entry) => entry.expiresAt,
      now: () => clock,
    });

    cache.set("live", { value: 1, expiresAt: 200 });
    cache.set("expired", { value: 2, expiresAt: 100 });
    expect(cache.size).toBe(1);
    expect(cache.get("expired")).toBeUndefined();
    expect(cache.get("live")?.value).toBe(1);

    cache.set("live", { value: 3, expiresAt: 50 });
    expect(cache.get("live")).toBeUndefined();

    cache.set("live", { value: 4, expiresAt: 200 });
    clock = 200;
    expect(cache.get("live")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  test("handles disabled capacity and explicit deletion", () => {
    const cache = new BoundedCache<number>("empty", 0);
    cache.set("a", 1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);

    const normal = new BoundedCache<number>("normal", 2);
    normal.set("a", 1);
    expect(normal.delete("a")).toBe(true);
    expect(normal.delete("a")).toBe(false);
    normal.set("b", 2);
    normal.clear();
    expect(normal.size).toBe(0);
  });

  test("TokenCache drops tokens at their expiration time", () => {
    let clock = 1000;
    const cache = new TokenCache(2, () => clock);
    const token = (expiresAt: number) => ({
      visitorData: "v",
      visitorDataToken: "v-token",
      poToken: "token",
      generatedAt: clock,
      expiresAt,
      source: "remote" as const,
    });

    cache.put("a", token(2000));
    cache.put("b", token(1500));
    expect(cache.size).toBe(2);
    expect(cache.get("b")?.poToken).toBe("token");

    clock = 1500;
    expect(cache.get("b")).toBeUndefined();
    expect(cache.size).toBe(1);
    expect(cache.remove("a")).toBe(true);
    expect(cache.size).toBe(0);
  });
});
