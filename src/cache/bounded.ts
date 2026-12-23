export interface BoundedCacheOptions<V> {
  expiresAt?: (value: V) => number;
  now?: () => number;
}

interface Slot<V> {
  value: V;
  touched: number;
}

/** Small in-memory cache with optional per-entry deadlines and least-recently-used eviction. */
export class BoundedCache<V> {
  private readonly slots = new Map<string, Slot<V>>();
  private readonly limit: number;
  private readonly expiresAt?: (value: V) => number;
  private readonly now: () => number;
  private sequence = 0;

  constructor(
    public readonly name: string,
    limit: number,
    options: BoundedCacheOptions<V> = {},
  ) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
    this.expiresAt = options.expiresAt;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.dropExpired(this.now());
    return this.slots.size;
  }

  get(key: string): V | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    if (this.expired(slot, this.now())) {
      this.slots.delete(key);
      return undefined;
    }
    slot.touched = ++this.sequence;
    return slot.value;
  }

  set(key: string, value: V): void {
    if (this.limit === 0) return;
    const now = this.now();
    if (this.expiresAt && this.expiresAt(value) <= now) {
      this.slots.delete(key);
      return;
    }
    this.dropExpired(now);
    if (!this.slots.has(key)) {
      while (this.slots.size >= this.limit) {
        const victim = this.leastRecentKey();
        if (victim === undefined) break;
        this.slots.delete(victim);
      }
    }
    this.slots.set(key, { value, touched: ++this.sequence });
  }

  delete(key: string): boolean {
    return this.slots.delete(key);
  }

  clear(): void {
    this.slots.clear();
  }

  private expired(slot: Slot<V>, now: number): boolean {
    return this.expiresAt !== undefined && this.expiresAt(slot.value) <= now;
  }

  private dropExpired(now: number): void {
    if (!this.expiresAt) return;
    for (const [key, slot] of this.slots) {
      if (this.expired(slot, now)) this.slots.delete(key);
    }
  }

  private leastRecentKey(): string | undefined {
    let victim: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, slot] of this.slots) {
      if (slot.touched < oldest) {
        oldest = slot.touched;
        victim = key;
      }
    }
    return victim;
  }
}
