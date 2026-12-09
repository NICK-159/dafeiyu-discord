import type { LlmConfig } from "../config.js";

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type UserContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface MultimodalUserMessage {
  role: "user";
  content: UserContentPart[];
}

export interface AssistantToolCallMessage {
  role: "assistant";
  content: string | null;
  tool_calls: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

export interface ToolResultMessage {
  role: "tool";
  tool_call_id: string;
  content: string;
}

export type LlmMessage =
  | ChatMessage
  | MultimodalUserMessage
  | AssistantToolCallMessage
  | ToolResultMessage;

export type LlmTurn =
  | { type: "text"; content: string }
  | { type: "tool_calls"; content: string | null; toolCalls: ToolCall[] };

export interface ChatCompleter {
  complete(messages: readonly LlmMessage[]): Promise<string>;
  completeWithTools?(
    messages: readonly LlmMessage[],
    tools?: readonly ToolDefinition[],
  ): Promise<LlmTurn>;
}

export type LlmErrorKind =
  | "timeout"
  | "network"
  | "http"
  | "vision_unsupported"
  | "invalid_response"
  | "empty";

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
> & {
  reasoningEffort?: LlmConfig["reasoningEffort"];
};

/**
 * 建立背景輔助任務（個人記憶整理、RAG 檢索判斷、每日頻道小日記）專用模型設定：
 * 壓低取樣溫度；若明確指定 auxReasoningEffort 則直接使用，否則在主設定有開啟思考時自動改送 none，
 * 避免思考鏈吃光輸出額度造成 JSON 截斷或逾時，同時不影響主對話與語音設定。
 */
export function createAuxiliaryLlmConfig(
  config: ChatCompletionsClientConfig,
  auxReasoningEffort?: LlmConfig["auxReasoningEffort"],
): ChatCompletionsClientConfig {
  const resolvedEffort = auxReasoningEffort ?? (config.reasoningEffort ? ("none" as const) : undefined);
  return {
    ...config,
    temperature: Math.min(config.temperature, 0.3),
    ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
  };
}

/**
 * 移除部分模型可能輸出的思考區塊與對話角色外洩標籤
 * （如 `<think>...</think>`、開頭的 `[user]...[/user]`、`[assistant]`、`<|im_start|>` 等），
 * 同時不破壞回覆正文中的程式碼區塊。
 */
export function stripReasoning(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  out = out.replace(/\[(?:think|thought)\][\s\S]*?\[\/(?:think|thought)\]/gi, "");
  const closing = out.toLowerCase().lastIndexOf("</think>");
  if (closing >= 0) out = out.slice(closing + "</think>".length);
  out = out.replace(/<think>[\s\S]*$/i, "");
  out = out.trimStart();

  // 清除模型開頭偶發外洩複誦的 [user]...[/user]、[system]...[/system] 或角色包裝標籤
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out
      .replace(/^\s*\[(?:user|system)\][\s\S]*?\[\/(?:user|system)\]\s*/i, "")
      .replace(/^\s*<(?:user|system)>[\s\S]*?<\/(?:user|system)>\s*/i, "")
      .replace(/^\s*(?:\[\/?assistant\]|<\/?assistant>|<\|im_start\|>\s*(?:assistant|user|system)?)\s*/i, "");
  }

  // 清除結尾殘留的角色結束標記
  out = out.replace(/\s*(?:\[\/assistant\]|<\/assistant>|<\|im_end\|>|<\|endoftext\|>)+\s*$/gi, "");

  // 清除程式碼區塊外的特殊模板控制符（保留 ```...``` 內的範例不誤傷）
  const parts = out.split(/(```[\s\S]*?```)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]!
      .replace(/<\|(?:im_start|im_end|endoftext)\|>/gi, "")
      .replace(/\[\/?assistant\]/gi, "");
  }
  return parts.join("").trim();
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** 連線被對端關閉或重設時的錯誤代碼：通常是閒置連線已被伺服器或中間代理關掉。 */
const CONNECTION_CLOSED_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]);

/** 只認 error.cause.code；沒有 cause 的錯誤、逾時與中止都不算。 */
function isConnectionClosedError(error: unknown): boolean {
  if (!(error instanceof Error) || isAbortLike(error)) return false;
  const code = (error.cause as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && CONNECTION_CLOSED_CODES.has(code);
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

interface RawToolCall {
  id?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
}

interface RawMessage {
  content?: unknown;
  tool_calls?: unknown;
}

function extractMessage(payload: unknown): RawMessage {
  const choices = (payload as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) {
    throw new LlmError("invalid_response", "模型 API 回應缺少 choices");
  }
  const first = choices[0] as { message?: unknown } | undefined;
  const message = first?.message;
  if (!message || typeof message !== "object") {
    throw new LlmError("invalid_response", "模型 API 回應缺少 message");
  }
  return message as RawMessage;
}

function parseToolCalls(raw: unknown): ToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: ToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as RawToolCall | null | undefined;
    const name = typeof item?.function?.name === "string" ? item.function.name.trim() : "";
    if (!name) continue;
    const id = typeof item?.id === "string" && item.id.trim() ? item.id.trim() : `call_${i + 1}`;
    const rawArgs = item?.function?.arguments;
    const args =
      typeof rawArgs === "string"
        ? rawArgs
        : rawArgs && typeof rawArgs === "object"
          ? JSON.stringify(rawArgs)
          : "{}";
    calls.push({ id, name, arguments: args });
  }
  return calls;
}

function extractTurn(payload: unknown, allowTools: boolean): LlmTurn {
  const message = extractMessage(payload);
  if (allowTools) {
    const toolCalls = parseToolCalls(message.tool_calls);
    if (toolCalls.length > 0) {
      const content =
        typeof message.content === "string" ? stripReasoning(message.content) || null : null;
      return { type: "tool_calls", content, toolCalls };
    }
  }
  const content = message.content;
  if (typeof content !== "string") {
    throw new LlmError("invalid_response", "模型 API 回應缺少 message.content");
  }
  const text = stripReasoning(content);
  if (text.length === 0) {
    throw new LlmError("empty", "模型 API 回傳了空白內容");
  }
  return { type: "text", content: text };
}

/** OpenAI 相容 Chat Completions 非串流請求。 */
export class ChatCompletionsClient implements ChatCompleter {
  constructor(
    private readonly config: ChatCompletionsClientConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(
    messages: readonly LlmMessage[],
    tools?: readonly ToolDefinition[],
  ): Promise<unknown> {
    const { timeoutMs, apiKey } = this.config;
    const signal = AbortSignal.timeout(timeoutMs);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const body: Record<string, unknown> = {
      model: this.config.model,
      messages,
      max_tokens: this.config.maxOutputTokens,
      temperature: this.config.temperature,
      stream: false,
    };
    if (this.config.reasoningEffort) {
      body.reasoning_effort = this.config.reasoningEffort;
    }
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    const send = (): Promise<Response> =>
      this.fetchImpl(this.config.apiUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });

    let response: Response;
    try {
      try {
        response = await send();
      } catch (error) {
        // 長時間保持的閒置連線可能已被對端關閉，送出時才發現；換新連線重試一次。
        // 沿用同一個 signal，總逾時不變。
        if (!isConnectionClosedError(error) || signal.aborted) throw error;
        response = await send();
      }
    } catch (error) {
      throw toLlmError(error, "network", timeoutMs);
    }

    if (!response.ok) {
      const raw = await readSnippet(response);
      // 服務若在錯誤內容回顯金鑰，避免寫進日誌。
      const detail = apiKey ? raw.split(apiKey).join("***") : raw;
      const hasImage = messages.some(
        (m) => m.role === "user" && Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"),
      );
      const isVisionUnsupported =
        hasImage &&
        response.status === 400 &&
        /vision|image|multimodal|mmproj/i.test(detail);
      throw new LlmError(
        isVisionUnsupported ? "vision_unsupported" : "http",
        `模型 API 回應 HTTP ${response.status}${detail ? `：${detail}` : ""}`,
        { status: response.status },
      );
    }

    try {
      return await response.json();
    } catch (error) {
      throw toLlmError(error, "invalid_response", timeoutMs);
    }
  }

  async complete(messages: readonly LlmMessage[]): Promise<string> {
    const payload = await this.request(messages);
    const turn = extractTurn(payload, false);
    if (turn.type !== "text") {
      throw new LlmError("invalid_response", "模型 API 回應缺少 message.content");
    }
    return turn.content;
  }

  async completeWithTools(
    messages: readonly LlmMessage[],
    tools?: readonly ToolDefinition[],
  ): Promise<LlmTurn> {
    const allowTools = Boolean(tools && tools.length > 0);
    const payload = await this.request(messages, tools);
    return extractTurn(payload, allowTools);
  }
}
