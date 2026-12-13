import type { DatabaseSync } from "node:sqlite";
import { MastraCompositeStore, MemoryStorage, type StorageResourceType } from "@mastra/core/storage";
import { prepareDiscordProfiles } from "./database.ts";
import { configureProfiles } from "./views.ts";

// 只提供 Mastra resource scope 的個人檔案。連線由 Bot 或維護指令持有，關閉此層不關閉主庫。
class ProfileStorage extends MemoryStorage {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    super();
    this.db = db;
  }

  override async getResourceById({resourceId}: {resourceId: string}): Promise<StorageResourceType | null> {
    const row = this.db.prepare(`SELECT workingMemory,createdAt,updatedAt,json(metadata) AS metadata
      FROM mastra_resources WHERE id=?`).get(resourceId);
    if (!row) return null;
    return {
      id:resourceId,
      workingMemory: row.workingMemory == null ? undefined : String(row.workingMemory),
      metadata: row.metadata == null ? undefined : JSON.parse(String(row.metadata)),
      createdAt:new Date(String(row.createdAt)), updatedAt:new Date(String(row.updatedAt)),
    };
  }

  override async updateResource(input: Parameters<MemoryStorage["updateResource"]>[0]) {
    if (input.fence || input.metadata !== undefined || typeof input.workingMemory !== "string")
      throw new Error("只支援更新個人 Working Memory");
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO mastra_resources(id,workingMemory,metadata,createdAt,updatedAt)
      VALUES(?,?,'{}',?,?) ON CONFLICT(id) DO UPDATE SET
      workingMemory=excluded.workingMemory, updatedAt=excluded.updatedAt`)
      .run(input.resourceId, input.workingMemory, now, now);
    return (await this.getResourceById({resourceId:input.resourceId}))!;
  }

  // Discord 的對話與歷史已有自己的儲存流程，禁止從個人檔案介面清空共用資料庫。
  private async unsupported(): Promise<never> { throw new Error("此儲存層僅供個人 Working Memory 使用"); }
  override dangerouslyClearAll = this.unsupported;
  override getThreadById = this.unsupported;
  override saveThread = this.unsupported;
  override updateThread = this.unsupported;
  override deleteThread = this.unsupported;
  override listMessages = this.unsupported;
  override listMessagesById = this.unsupported;
  override saveMessages = this.unsupported;
  override updateMessages = this.unsupported;
  override listThreads = this.unsupported;
}

export async function openProfileStore(root: string, db: DatabaseSync) {
  const moved = prepareDiscordProfiles(db, root);
  configureProfiles(db);
  if (moved) console.log(`[memory] 已核對並移轉 ${moved} 份 Discord 個人檔案至主資料庫`);
  const store = new MastraCompositeStore({
    id:"discord-profiles", domains:{memory:new ProfileStorage(db)},
  });
  await store.init();
  return store;
}
