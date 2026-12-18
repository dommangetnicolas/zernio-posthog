import { Redis } from "@upstash/redis";

/** The few key-value operations cursor mode needs. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Sets the key only if it does not exist. Returns true when it was set. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** Deletes the key only if it still holds value. */
  deleteIfEquals(key: string, value: string): Promise<void>;
}

export class UpstashStore implements KeyValueStore {
  private readonly redis: Redis;

  constructor(config: { url: string; token: string }) {
    this.redis = new Redis({ url: config.url, token: config.token, automaticDeserialization: false });
  }

  async get(key: string): Promise<string | null> {
    return (await this.redis.get<string>(key)) ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, value, { ex: ttlSeconds });
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    return (await this.redis.set(key, value, { nx: true, ex: ttlSeconds })) === "OK";
  }

  async deleteIfEquals(key: string, value: string): Promise<void> {
    await this.redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
      [key],
      [value],
    );
  }
}

/** In-memory store: for tests, and per instance for webhook replay protection without Upstash. */
export class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async get(key: string): Promise<string | null> {
    const entry = this.data.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.data.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (this.data.size >= 1000) this.prune();
    this.data.set(key, { value, expiresAt: this.now() + ttlSeconds * 1000 });
  }

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if ((await this.get(key)) !== null) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  async deleteIfEquals(key: string, value: string): Promise<void> {
    if ((await this.get(key)) === value) this.data.delete(key);
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.data) if (entry.expiresAt <= now) this.data.delete(key);
  }
}
