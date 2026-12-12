import { cleanText, type SearchResult, type WebSearchProvider } from "./web-search.js";

export class ThreadsSearchProvider implements WebSearchProvider {
  readonly name = "threads";

  constructor(
    private readonly options: { accessToken: string; timeoutMs: number },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string, maxResults: number): Promise<SearchResult[]> {
    const url = new URL("https://graph.threads.net/keyword_search");
    url.search = new URLSearchParams({
      q: query,
      search_type: "RECENT",
      fields: "username,text,permalink,timestamp",
      limit: String(maxResults),
    }).toString();

    // 不將底層例外、回應本文或含權杖的分頁網址傳給日誌與模型。
    const { accessToken, timeoutMs } = this.options;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new Error("Threads 連線失敗或逾時");
    }
    if (!response.ok) throw new Error(`Threads 回應 HTTP ${response.status}`);
    const payload = await response.json().catch(() => null);
    if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) {
      throw new Error("Threads 回應格式錯誤");
    }

    const results: SearchResult[] = [];
    for (const post of payload.data) {
      const link = post?.permalink;
      if (typeof link !== "string" || !/^https:\/\/(www\.)?threads\.(net|com)\/@[\w.]+\/post\/[\w-]+(?:\/|[?#].*)?$/.test(link)) continue;
      const date = cleanText(post.timestamp, 40);
      results.push({
        title: "Threads @" + cleanText(post.username, 60),
        snippet: cleanText(post.text, 240),
        url: link.split(/[?#]/)[0]!,
        ...(date ? { publishedDate: date } : {}),
      });
      if (results.length >= maxResults) break;
    }
    return results;
  }
}
