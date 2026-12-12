import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MastraCompositeStore } from "@mastra/core/storage";
import { LibSQLStore } from "@mastra/libsql";

// 兩個程序從同一 checkout 啟動，不能依賴 mastra dev 的工作目錄。
// Bot 只開啟追蹤庫，不開啟 Studio 的聊天庫或個人檔案。
export function openTraces(checkout) {
  const directory = resolve(checkout, "data/studio");
  mkdirSync(directory, { recursive: true });
  return new LibSQLStore({
    id: "bot-traces", url: pathToFileURL(resolve(directory, "traces.db")).href,
  });
}

export async function studioStorage(chat, traces) {
  const observability = await traces.getStore("observability");
  if (!observability) throw new Error("無法取得 Studio 追蹤庫");
  return new MastraCompositeStore({
    id: "studio-with-traces", default: chat, domains: { observability },
  });
}
