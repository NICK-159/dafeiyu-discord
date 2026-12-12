import { timed } from "../threads-timing.js";

// 僅保留公開內容的成功結果。一般查詢不延長有效期限，明確要求更新時略過舊資料。
export class ThreadsCache<T> {
  private readonly values = new Map<string, { expires: number; value: T }>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(private readonly stage: "post-cache" | "share-cache" | "vision-cache",
    private readonly ttl: number, private readonly now = Date.now,
    private readonly cacheable: (value: T) => boolean = Boolean, private readonly capacity = 128) {}

  async read(key: string, load: () => Promise<T>, refresh = false): Promise<T> {
    const running = this.pending.get(key);
    if (running) return timed("coalesced", () => running);
    const cached = this.values.get(key);
    if (!refresh && cached && cached.expires > this.now()) {
      return timed(this.stage, async () => cached.value);
    }
    this.values.delete(key);
    const job = Promise.resolve().then(load);
    this.pending.set(key, job);
    try {
      const value = await job;
      if (this.cacheable(value)) {
        for (const [id, item] of this.values) if (item.expires <= this.now()) this.values.delete(id);
        if (this.values.size >= this.capacity) this.values.delete(this.values.keys().next().value!);
        const expires = this.now() + this.ttl;
        this.values.set(key, { expires, value });
        setTimeout(() => {
          if (this.values.get(key)?.expires === expires) this.values.delete(key);
        }, this.ttl).unref();
      }
      return value;
    } finally {
      this.pending.delete(key);
    }
  }
}
