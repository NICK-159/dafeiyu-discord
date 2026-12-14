import type { SongProgress } from "./song-eta.js";

type Job<T> = {
  controller: AbortController;
  listeners: Set<SongProgress>;
  last?: Parameters<SongProgress>;
  result: Promise<T>;
};

/** 不同伺服器可等待同一份結果。最後一位離開時才取消底層工作。 */
export class SongJobs<T> {
  private readonly pending = new Map<string, Job<T>>();

  async join(key: string, signal: AbortSignal, run: (signal: AbortSignal, report: SongProgress) => Promise<T>,
    progress?: SongProgress): Promise<T> {
    signal.throwIfAborted();
    let job = this.pending.get(key);
    if (!job) {
      const controller = new AbortController();
      const listeners = new Set<SongProgress>();
      const report: SongProgress = (...args) => {
        current.last = args;
        for (const notify of listeners) notify(...args);
      };
      const current: Job<T> = {
        controller, listeners,
        result: Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return run(controller.signal, report);
        }).finally(() => {
          if (this.pending.get(key) === current) this.pending.delete(key);
        }),
      };
      this.pending.set(key, current);
      job = current;
    }
    const active = job;
    const notify: SongProgress = (...args) => progress?.(...args);
    active.listeners.add(notify);
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        active.listeners.delete(notify);
        if (!active.listeners.size) {
          if (this.pending.get(key) === active) this.pending.delete(key);
          active.controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });
      active.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
      if (active.last) notify(...active.last);
    });
  }
}

/** 呼叫者可先離開，下一份工作仍會等前一個子程序完全結束。 */
export class SongQueue {
  private tail = Promise.resolve();
  private count = 0;

  run<T>(signal: AbortSignal, work: () => Promise<T>, waiting?: () => void): Promise<T> {
    if (this.count) waiting?.();
    this.count++;
    const result = this.tail.then(() => {
      signal.throwIfAborted();
      return work();
    }).finally(() => { this.count--; });
    this.tail = result.then(() => {}, () => {});
    return result;
  }
}
