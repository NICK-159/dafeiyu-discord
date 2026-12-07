import type { AutoMemoryExtractor } from "./auto-memory.js";
import { ChatEngine, SerialQueue, type Replier } from "../core/chat.js";
import { MemoryError } from "./memory-errors.js";
import type { MemoryStore } from "./memory.js";
import { formatPersonalMemoryReference } from "../core/text.js";

const HELP = "記憶指令格式：/remember 名稱=內容、/memories、/forget 名稱、/forget-all。輸入 /help 查看全部指令。";

/** 終端機聊天的明確記憶操作；不讓模型決定寫入或刪除資料。 */
export class RememberingChat implements Replier {
  private readonly queue: SerialQueue;
  private readonly snapshots = new Map<string, string>();
  constructor(
    private readonly engine: ChatEngine,
    private readonly store: MemoryStore | null,
    queueMaxPending: number,
    private readonly owner = "cli-local-user",
    private readonly autoMemory: AutoMemoryExtractor | null = null,
  ) { this.queue = new SerialQueue(queueMaxPending); }

  reply(channelId: string, text: string, speaker?: string): Promise<string> {
    return this.queue.enqueue(async () => {
      if (text.startsWith("/")) return this.command(channelId, text);
      const facts = this.store?.list(channelId, this.owner) ?? [];
      const snapshot = JSON.stringify(facts);
      if (this.snapshots.has(channelId) && this.snapshots.get(channelId) !== snapshot) {
        this.engine.resetChannel(channelId);
      }
      this.snapshots.delete(channelId);
      this.snapshots.set(channelId, snapshot);
      if (this.snapshots.size > 100) this.snapshots.delete(this.snapshots.keys().next().value!);
      const answer = await this.engine.reply(
        channelId,
        text,
        speaker,
        facts.length > 0
          ? { formatMemory: (maxTokens) => formatPersonalMemoryReference(facts, maxTokens) }
          : undefined,
      );
      if (this.autoMemory) {
        void this.autoMemory.schedule(channelId, this.owner, speaker ?? "使用者", text, answer);
      }
      return answer;
    });
  }

  resetChannel(channelId: string): Promise<void> {
    return this.queue.enqueue(async () => { this.engine.resetChannel(channelId); });
  }

  private command(scope: string, text: string): string {
    if (!this.store) return "持久記憶目前已停用。輸入 /help 查看可用指令。";
    const match = /^\/(remember|memories|forget|forget-all)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return HELP;
    const command = match[1];
    const argument = match[2]?.trim() ?? "";
    try {
      if (command === "remember") {
        const separator = argument.indexOf("=");
        if (separator < 1) return HELP;
        this.store.set(scope, this.owner, argument.slice(0, separator).trim(), argument.slice(separator + 1).trim());
        this.engine.resetChannel(scope);
        return "已儲存；同名項目會更新。為避免舊資訊殘留，已清除這裡的短期對話。";
      }
      if (command === "forget") {
        if (!argument) return HELP;
        const removed = this.store.forget(scope, this.owner, argument);
        this.engine.resetChannel(scope);
        return removed ? "已忘記，並清除這裡的短期對話。" : "沒有這項記憶；已清除這裡的短期對話。";
      }
      if (argument) return HELP;
      if (command === "forget-all") {
        this.store.clear(scope, this.owner);
        this.engine.resetChannel(scope);
        return "已刪除這裡的全部持久記憶與短期對話。";
      }
      const facts = this.store.list(scope, this.owner);
      return facts.length ? facts.map((fact) => `${fact.key}=${fact.value}`).join("\n") : "目前沒有持久記憶。";
    } catch (error) {
      if (error instanceof MemoryError) return error.message;
      throw error;
    }
  }
}
