import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { formatPersonalMemoryReference } from "../core/text.js";
import type { ChatCompleter } from "../core/llm.js";
import type { ReplyContext } from "../core/chat.js";
import type { MemoryFact } from "./memory.js";

export interface Member { guildId: string; userId: string }
export interface BotQuestion { text: string; at: number }

// 每個頻道只接續大肥魚剛送出的單一回覆。插話、回覆另一則訊息或逾時都會消耗這次機會。
export class PendingQuestions {
  private readonly pending = new Map<string, BotQuestion & { id: string; userId: string }>();

  sent(channelId: string, userId: string, id: string, at: number, content: string) {
    this.pending.delete(channelId);
    const text = content.trim();
    if (text.length <= 240 && /[?？]$/u.test(text)) this.pending.set(channelId, { id, userId, at, text });
  }

  take(channelId: string, userId: string, at: number, replyToId?: string): BotQuestion | undefined {
    const last = this.pending.get(channelId);
    this.pending.delete(channelId);
    if (!last || last.userId !== userId || (replyToId && last.id !== replyToId) ||
        at < last.at || at - last.at > 120_000) return;
    return { at: last.at, text: last.text };
  }
}

export interface Observation extends Member {
  memberRefs?: {id:string;name:string}[];
  botId?:string;
  channelId: string;
  session: string | undefined;
  id: string;
  at: number;
  text: string;
  answer: string;
  question?: BotQuestion;
  confirmationOnly?: boolean;
  relationOnly?: boolean;
}
export interface ProfileView {
  facts: (MemoryFact & {evidence?:boolean})[];
  summary?: string;
  pending: MemoryFact[];
}
export interface WorkingMemory {
  relations?(member:Member,channelId?:string): (MemoryFact & {summary:string})[];
  hasField(key: string): boolean;
  view(member: Member, channelId?: string): Promise<ProfileView>;
  manage(member: Member, op: "remember" | "forget" | "clear" | "dismiss" | "undo", key?: string, value?: string): Promise<string>;
  observe(member: Member, channelId: string): string | undefined;
  learn(event: Observation): Promise<void>;
  replay(guilds: ReadonlyMap<string, string>, botId: string, before: number): Promise<void>;
  close(): Promise<void>;
}
export interface WorkingOptions {
  client: ChatCompleter;
  database: DatabaseSync;
  replayEnabled?: boolean;
  replayClient?(signal: AbortSignal): ChatCompleter;
  channels: ReadonlySet<string>;
  auto: boolean;
  ttlDays: number;
  isIdle(): boolean;
  changed(member: Member): void;
}

export async function openWorkingMemory(root: string, options: WorkingOptions): Promise<WorkingMemory> {
  const { openProfiles } = await import(pathToFileURL(resolve(root, "studio/bot-memory.ts")).href);
  return openProfiles(root, options);
}

export function workingFacts(legacy: readonly MemoryFact[], profile: ProfileView): MemoryFact[] {
  const keys = new Set(profile.facts.filter(f => f.source === "manual").map(f => f.key));
  const retained = legacy.filter(f => !keys.has(f.key));
  const existing = new Set(retained.map(f => f.key));
  const visible=profile.facts.filter(f => !f.evidence && !existing.has(f.key));
  // 舊版手動指定與來源同名時，不用摘要覆蓋手動指定。
  const conflict=profile.facts.some(f=>f.evidence && existing.has(f.key));
  if (profile.summary && !conflict && !existing.has("個人摘要")) {
    visible.push({key:"個人摘要",value:profile.summary,source:"channel"});
  }
  return [...visible, ...retained];
}

// 語音只套用互動偏好。多人同時說話、未指定的頻道及讀取失敗時均不帶個人資料。
export async function voicePreferences(
  profiles: WorkingMemory, channels: ReadonlySet<string>, guildId: string, channelId: string, users: ReadonlySet<string>,
): Promise<Pick<ReplyContext, "memoryKey" | "formatMemory" | "isolateMemory">> {
  const context = { isolateMemory: true };
  const [userId] = users;
  if (!userId || users.size !== 1 || !channels.has(channelId)) return context;
  try {
    const { facts } = await profiles.view({ guildId, userId });
    const preferences = facts.filter(f => ["語音偏好", "回答長度", "聊天風格", "偏好語言"].includes(f.key));
    if (preferences.length) return {
      ...context, memoryKey: `guild:${guildId}:${userId}`,
      formatMemory: budget => formatPersonalMemoryReference(preferences, budget),
    };
  } catch {
    console.warn("[memory] 無法載入語音互動偏好，略過本輪記憶");
  }
  return context;
}
