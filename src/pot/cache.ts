import { BoundedCache } from "../cache/bounded.ts";

export interface TokenBundle {
  visitorData: string;
  visitorDataToken: string;
  poToken: string;
  videoIdToken?: string;
  contentBinding?: string;
  coldStartToken?: string;
  generatedAt: number;
  expiresAt: number;
  source: "local-botguard" | "remote";
  attested?: boolean;
}

/** LRU-backed store for minted tokens, expiring entries at their own deadline. */
export class TokenCache {
  private readonly entries: BoundedCache<TokenBundle>;

  constructor(limit: number, now: () => number = Date.now) {
    this.entries = new BoundedCache<TokenBundle>("pot", limit, {
      expiresAt: (entry) => entry.expiresAt,
      now,
    });
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): TokenBundle | undefined {
    return this.entries.get(key);
  }

  put(key: string, bundle: TokenBundle): void {
    this.entries.set(key, bundle);
  }

  remove(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
