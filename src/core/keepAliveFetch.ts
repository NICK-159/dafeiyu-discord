import { Agent, fetch as undiciFetch } from "undici";

export interface KeepAliveFetch {
  /** 走專用連線池的 fetch；介面與全域 fetch 相同。 */
  fetchImpl: typeof fetch;
  /** 立即關閉連線池內所有連線（含進行中的請求）；可重複呼叫。 */
  close(): Promise<void>;
}

/**
 * 建立閒置連線可保持 keepAliveMs 毫秒的專用連線池。
 *
 * Node 內建 fetch 的閒置連線約 4 秒就關閉；遠端 HTTPS 端點每次重新握手要多花數百毫秒，
 * 而語音對話每輪間隔通常超過 4 秒，所以這裡把閒置保持時間拉長。
 * Agent 與 fetch 必須來自同一個 undici 套件：npm 版的 Agent 不能交給 Node 內建 fetch 使用。
 */
export function createKeepAliveFetch(keepAliveMs: number): KeepAliveFetch {
  const agent = new Agent({
    keepAliveTimeout: keepAliveMs,
    // 伺服器若以 Keep-Alive 標頭提示更長的時間，也以設定值為上限。
    keepAliveMaxTimeout: keepAliveMs,
  });
  let closed: Promise<void> | undefined;

  // undici 套件的 fetch 與全域 fetch 行為相同，但 RequestInit／Response 型別宣告各自獨立而不相容，
  // 所以只在這個邊界轉型；呼叫端一律以全域 fetch 的型別使用。
  const pooledFetch = (input: unknown, init?: Record<string, unknown>): Promise<unknown> =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher: agent,
    });

  return {
    fetchImpl: pooledFetch as unknown as typeof fetch,
    close: () => (closed ??= agent.destroy()),
  };
}
