import type { ChatCompleter, LlmMessage, LlmTurn, ToolDefinition } from "../core/llm.js";

/** 一次實際送往模型的請求紀錄（供 /prompt 與 /debug 顯示）。 */
export interface RecordedLlmCall {
  /** 請求來源標籤，例如「主模型」「RAG 規劃」。 */
  label: string;
  kind: "complete" | "completeWithTools";
  /** 送出當下的 messages 快照（已是預算裁切後的最終內容）。 */
  messages: LlmMessage[];
  /** 本次請求附帶的工具名稱；未附帶工具時為空陣列。 */
  toolNames: string[];
  response?: string | LlmTurn;
  error?: string;
}

/**
 * ChatCompleter decorator：原樣轉呼叫 inner，並把每次請求與回應交給 onCall。
 * inner 沒有 completeWithTools 時，回傳物件也不會定義該方法
 * （ChatEngine 以方法存在與否判斷是否進入工具模式，不可改變其判斷結果）。
 */
export function createRecordingCompleter(
  inner: ChatCompleter,
  label: string,
  onCall: (call: RecordedLlmCall) => void,
): ChatCompleter {
  const snapshot = (messages: readonly LlmMessage[]): LlmMessage[] =>
    structuredClone(messages) as LlmMessage[];
  const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  const recorder: ChatCompleter = {
    async complete(messages) {
      const call: RecordedLlmCall = { label, kind: "complete", messages: snapshot(messages), toolNames: [] };
      try {
        const response = await inner.complete(messages);
        call.response = response;
        return response;
      } catch (error) {
        call.error = describe(error);
        throw error;
      } finally {
        onCall(call);
      }
    },
  };

  if (inner.completeDetailed) {
    recorder.completeDetailed = async (messages) => {
      const call: RecordedLlmCall = { label, kind: "complete", messages: snapshot(messages), toolNames: [] };
      try {
        const response = await inner.completeDetailed!(messages);
        call.response = response.content;
        return response;
      } catch (error) {
        call.error = describe(error);
        throw error;
      } finally {
        onCall(call);
      }
    };
  }

  if (inner.completeWithTools) {
    recorder.completeWithTools = async (
      messages: readonly LlmMessage[],
      tools?: readonly ToolDefinition[],
    ): Promise<LlmTurn> => {
      const call: RecordedLlmCall = {
        label,
        kind: "completeWithTools",
        messages: snapshot(messages),
        toolNames: (tools ?? []).map((tool) => tool.function.name),
      };
      try {
        const response = await inner.completeWithTools!(messages, tools);
        call.response = structuredClone(response);
        return response;
      } catch (error) {
        call.error = describe(error);
        throw error;
      } finally {
        onCall(call);
      }
    };
  }
  return recorder;
}

function renderMessage(message: LlmMessage): string {
  if (message.role === "tool") {
    return `[tool 結果 ${message.tool_call_id}]\n${message.content}`;
  }
  if (message.role === "assistant" && "tool_calls" in message) {
    const calls = message.tool_calls
      .map((call) => `${call.function.name}(${call.function.arguments})`)
      .join("、");
    return `[assistant 工具呼叫] ${calls}${message.content ? `\n${message.content}` : ""}`;
  }
  if (typeof message.content === "string") {
    return `[${message.role}]\n${message.content}`;
  }
  const parts = message.content
    .map((part) => (part.type === "text" ? part.text : "[圖片]"))
    .join("\n");
  return `[${message.role}]\n${parts}`;
}

function renderResponse(call: RecordedLlmCall): string {
  if (call.error !== undefined) return `[請求失敗] ${call.error}`;
  const response = call.response;
  if (response === undefined) return "[無回應]";
  if (typeof response === "string") return `[模型原始回應]\n${response}`;
  if (response.type === "text") return `[模型原始回應]\n${response.content}`;
  const calls = response.toolCalls.map((c) => `${c.name}(${c.arguments})`).join("、");
  return `[模型要求工具呼叫] ${calls}`;
}

/** 將本輪所有 LLM 請求整理成可閱讀的完整文字（含預算裁切後的最終 messages 與工具往返）。 */
export function formatRecordedCalls(calls: readonly RecordedLlmCall[]): string {
  if (calls.length === 0) return "（本輪沒有送出任何 LLM 請求）\n";
  const blocks = calls.map((call, index) => {
    const toolLabel = call.toolNames.length > 0 ? `｜附帶工具：${call.toolNames.join("、")}` : "";
    const header = `──── 請求 ${index + 1}／${calls.length}｜${call.label}｜${call.messages.length} 則 messages${toolLabel} ────`;
    return [header, ...call.messages.map(renderMessage), renderResponse(call)].join("\n");
  });
  return blocks.join("\n\n") + "\n";
}
