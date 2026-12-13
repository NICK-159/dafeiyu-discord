import { ThreadsCache } from "./threads-cache.js";
import { timed } from "../threads-timing.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "./tools.js";

export const threadsSkillDirectory = fileURLToPath(
  new URL("../../skills/threads", import.meta.url),
).replaceAll("\\", "/");

/** 只檢查本輪使用者的原文。不要把人設、歷史、檢索內容或工具結果傳進來。 */
export function wantsThreads(text: string): boolean {
  const input = text.normalize("NFKC");
  const link = /(?:^|[^\w./-])(?:https?:\/\/)?(?:www\.)?threads\.(?:net|com)(?=\/|$|[?#\s>])/iu;
  if (link.test(input)) return true;
  const plain = input.replace(/https?:\/\/\S+/giu, "").trim();
  const slang = plain.replace(/(?:乾|干|清|酥|香|爽|鬆|薄)脆|脆(?:皮|片|餅|肉|笛|瓜|弱|口|麵|骨|脆)/gu, "");
  if (
    /脆\s*(?:熱門|熱搜|趨勢|話題|上|裡|的(?:貼文|留言|討論|動態|文章)|文|友|最近|在吵)|(?:逛|滑|看|搜|查|刷|打開|去|上)(?:一下|看|一看)?\s*脆|^脆(?:$|[\s，。？！])/u.test(
      slang,
    )
  )
    return true;
  if (
    /\b(?:discord|cpu|gpu|python|java|worker|multi)\s*[-_ ]?threads?\b|\bthreads?\s+(?:pool|per core)\b|執行緒|线程|多線程|討論串頻道|<thead\b/iu.test(
      plain,
    )
  )
    return false;
  return /\bthreads\b(?!\.)|^(?:thread|thead)$|\b(?:thread|thead)\b(?=\s*(?:上|裡|社群|帳號|貼文|留言|最近))|(?:查|搜|逛|滑|刷|看|用|去|關於|打開|搜尋)(?:一下|看)?\s*(?:thread|thead)\b/iu.test(
    plain,
  );
}

// 只有單一貼文或單純請人看貼文才預讀。搜尋、僅查留言、多連結仍交由模型判斷。
export function directThreadsPost(text: string) {
  const match = /^(?:(?:你看|幫我看一下|幫我看|看看|請摘要)\s*)?<?https?:\/\/(?:www\.)?threads\.(?:com|net)\/(?:@[\w.]+\/post|t|share)\/([\w-]{1,48})\/?(?:[?#][^\s<>]*)?>?$/iu.exec(text.trim());
  return match?.[1];
}

let body: string | undefined;
export function threadsInstructions(): string {
  if (!body) {
    const raw = readFileSync(new URL("../../skills/threads/SKILL.md", import.meta.url), "utf8");
    const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]+)$/.exec(raw);
    if (!match?.[1]?.trim()) throw new Error("Threads SKILL.md 缺少使用策略");
    body = match[1].trim();
  }
  return body;
}

export const threadsActions = [
  "search",
  "post",
  "original",
  "replies",
  "conversation",
  "profile",
  "posts",
  "trending",
] as const;

type Share = { id: string; author?: string | undefined };
const sharesByReader = new WeakMap<AgentTool, ThreadsCache<Share | undefined>>();

export async function resolveShare(code: string, request: typeof fetch = fetch) {
  if (!/^[\w-]{1,48}$/.test(code)) return;
  const origin = "https://www.threads.com";
  try {
    const res = await request(origin + "/share/" + code, { redirect: "manual", signal: AbortSignal.timeout(3500) });
    await res.body?.cancel();
    const location = res.headers.get("location");
    if (!location || res.status < 300 || res.status >= 400) return;
    const target = new URL(location, origin);
    if (target.origin !== origin || target.username || target.password) return;
    const match = /^\/(?:@([\w.]{1,30})\/post|t)\/([\w-]{1,48})\/?$/.exec(target.pathname);
    if (match) return { id: match[2]!, author: match[1] };
  } catch { return; }
}

/** 統一唯讀操作，保留底層工具本身的參數檢查。 */
export function threadsTool(available: readonly AgentTool[], currentText = "", request: typeof fetch = fetch): AgentTool {
  const handlers = new Map<string, AgentTool>();
  for (const action of threadsActions) {
    const tool = available.find((t) => t.name === "threads_" + action);
    if (tool) handlers.set(action, tool);
  }
  const name = "threads";
  return {
    name,
    definition: {
      type: "function",
      function: {
        name,
        description: "查脆。value 填關鍵字、貼文短碼或帳號。",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: [...handlers.keys()] },
            value: { type: "string" },
          },
          required: ["action"],
          additionalProperties: false,
        },
      },
    },
    async execute(args, options) {
      let author: string | undefined;
      const refresh = /最新|重新|刷新|更新留言|再查一次|refresh/i.test(currentText);
      if (handlers.has("post") && typeof args.value === "string" &&
          ["search", "post", "original", "conversation", "replies"].includes(String(args.action))) {
        const shares = currentText.matchAll(/(?:^|[^\w./-])https?:\/\/(?:www\.)?threads\.(?:com|net)\/share\/([\w-]{1,48})(?=[/?#\s>)，。]|$)/giu);
        for (const [raw, code] of shares) {
          if (!code || (args.value !== code && args.value.replace(/[?#].*$/, "").replace(/\/$/, "") !== raw.slice(raw.indexOf("http")))) continue;
          const reader = handlers.get("post")!;
          let cache = sharesByReader.get(reader);
          if (!cache) {
            cache = new ThreadsCache("share-cache", 30 * 60_000);
            sharesByReader.set(reader, cache);
          }
          const target = await cache.read(code, () => timed("share-redirect", () => resolveShare(code, request)), refresh);
          if (!target) return "目前無法解析分享連結，請提供原貼文網址。";
          author = target.author;
          args = { ...args, action: args.action === "search" ? "post" : args.action, value: target.id };
          break;
        }
      }
      const tool = typeof args.action === "string" && handlers.get(args.action);
      if (!tool || Object.keys(args).some((k) => k !== "action" && k !== "value")) return "不支援此操作。";
      const required = tool.definition.function.parameters.required;
      const field = Array.isArray(required) ? required[0] : undefined;
      if (
        field
          ? typeof args.value !== "string" || !args.value.trim()
          : args.value !== undefined && args.value !== ""
      )
        return "請確認查詢參數。";
      if ((args.action === "post" || args.action === "original") && !author) {
        const links = currentText.matchAll(/(?:^|[^\w./-])https?:\/\/(?:www\.)?threads\.(?:com|net)\/@([\w.]{1,30})\/post\/([\w-]{1,48})(?=[/?#\s>)，。]|$)/giu);
        for (const link of links) if (link[2] === args.value) { author = link[1]; break; }
      }
      return tool.execute(field ? { [field]: args.value } : {}, { author, refresh, receiveAlbum: options?.receiveAlbum });
    },
  };
}
