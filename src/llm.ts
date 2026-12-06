import type { LlmConfig } from "./config.js";

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatCompleter {
  complete(messages: ChatMessage[]): Promise<string>;
}

export type LlmErrorKind = "timeout" | "network" | "http" | "invalid_response" | "empty";

export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly status: number | undefined;

  constructor(kind: LlmErrorKind, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LlmError";
    this.kind = kind;
    this.status = options?.status;
  }
}

export type ChatCompletionsClientConfig = Pick<
  LlmConfig,
  "apiUrl" | "model" | "apiKey" | "timeoutMs" | "maxOutputTokens" | "temperature"
>;

/** 移除部分模型可能輸出的思考區塊。 */
export function stripReasoning(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const closing = out.toLowerCase().lastIndexOf("</think>");
  if (closing >= 0) out = out.slice(closing + "</think>".length);
  out = out.replace(/<think>[\s\S]*$/i, "");
  return out.trim();
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

function toLlmError(error: unknown, fallback: "network" | "invalid_response", timeoutMs: number): LlmError {
  if (isAbortLike(error)) {
    return new LlmError("timeout", `模型 API 在 ${timeoutMs} 毫秒內沒有完成回應`, { cause: error });
  }
  const reason = error instanceof Error ? error.message : String(error);
  const label = fallback === "network" ? "無法連線到模型 API" : "模型 API 回應格式錯誤";
  return new LlmError(fallback, `${label}：${reason}`, { cause: error });
}

async function readSnippet(response: Response): Promise<string> {
  try {
    return (await response.text()).replace(/\s+/g, " ").trim().slice(0, 200);
  } catch {
    return "";
  }
}

function extractContent(payload: unknown): string {
  const choices = (payload as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) {
    throw new LlmError("invalid_response", "模型 API 回應缺少 choices");
  }
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content !== "string") {
    throw new LlmError("invalid_response", "模型 API 回應缺少 message.content");
  }
  return content;
}

/** OpenAI 相容 Chat Completions 非串流請求。 */
export class ChatCompletionsClient implements ChatCompleter {
  constructor(
    private readonly config: ChatCompletionsClientConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(messages: ChatMessage[]): Promise<string> {
    const { timeoutMs, apiKey } = this.config;
    const signal = AbortSignal.timeout(timeoutMs);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.config.model,
          messages,
          max_tokens: this.config.maxOutputTokens,
          temperature: this.config.temperature,
          stream: false,
        }),
        signal,
      });
    } catch (error) {
      throw toLlmError(error, "network", timeoutMs);
    }

    if (!response.ok) {
      const raw = await readSnippet(response);
      // 服務若在錯誤內容回顯金鑰，避免寫進日誌。
      const detail = apiKey ? raw.split(apiKey).join("***") : raw;
      throw new LlmError(
        "http",
        `模型 API 回應 HTTP ${response.status}${detail ? `：${detail}` : ""}`,
        { status: response.status },
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw toLlmError(error, "invalid_response", timeoutMs);
    }

    const text = stripReasoning(extractContent(payload));
    if (text.length === 0) {
      throw new LlmError("empty", "模型 API 回傳了空白內容");
    }
    return text;
  }
}
