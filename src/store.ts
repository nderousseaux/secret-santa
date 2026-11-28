import { randomBytes } from 'node:crypto';

/**
 * A generic in-memory TTL store keyed by an unguessable random id.
 *
 * Used for:
 *   - the draw store (one active draw per session), and
 *   - the auth session store (access-password sessions).
 *
 * Entries expire after `ttlMs` and are also garbage-collected lazily on
 * access. There is no durable storage anywhere — restart wipes everything,
 * which is the intended behaviour.
 */
export class TtlStore<T> {
  private readonly items = new Map<string, { value: T; expiresAt: number }>();
  private readonly ttlMs: number;
  private now: () => number;

  constructor(ttlMs: number, now: () => number = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  private key(): string {
    // 256 bits of entropy, hex — not guessable, not sequential.
    return randomBytes(32).toString('hex');
  }

  /** Create a new entry, returning its id. */
  put(value: T): string {
    const id = this.key();
    this.items.set(id, { value, expiresAt: this.now() + this.ttlMs });
    return id;
  }

  /** Get an entry, or undefined if missing/expired. */
  get(id: string): T | undefined {
    const item = this.items.get(id);
    if (!item) return undefined;
    if (this.now() >= item.expiresAt) {
      this.items.delete(id);
      return undefined;
    }
    return item.value;
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  /** Update the value and refresh the expiry. */
  set(id: string, value: T): void {
    const item = this.items.get(id);
    if (!item) return;
    item.value = value;
    item.expiresAt = this.now() + this.ttlMs;
  }

  delete(id: string): void {
    this.items.delete(id);
  }

  /** Drop all expired entries (called periodically). */
  purge(): void {
    const t = this.now();
    for (const [id, item] of this.items) {
      if (t >= item.expiresAt) this.items.delete(id);
    }
  }

  get size(): number {
    return this.items.size;
  }
}
