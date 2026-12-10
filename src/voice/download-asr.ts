import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadEnv, resolvePersonaPath } from "../config.js";
import { ASR_MODEL_SOURCE_MARKER, planAsrModelDownload, selectAsrModelSpec } from "./asr-model.js";

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readMarker(markerPath: string): Promise<string | null> {
  try {
    return await readFile(markerPath, "utf8");
  } catch {
    return null;
  }
}

/** 將檔案下載到 `<目標>.part` 並回傳暫存路徑；失敗時刪除暫存檔。 */
async function downloadToPart(url: string, targetPath: string): Promise<string> {
  const name = path.basename(targetPath);
  await mkdir(path.dirname(targetPath), { recursive: true });
  console.log(`[asr] 正在下載 ${name}…`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`下載失敗（HTTP ${response.status}）：${url}`);
  }
  const totalBytes = Number(response.headers.get("content-length") ?? "0");
  const tempPath = `${targetPath}.part`;
  let downloaded = 0;
  let lastLoggedPct = -10;

  const nodeStream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  nodeStream.on("data", (chunk: Buffer) => {
    downloaded += chunk.length;
    if (totalBytes > 0) {
      const pct = Math.floor((downloaded / totalBytes) * 100);
      if (pct >= lastLoggedPct + 20) {
        lastLoggedPct = pct;
        const mb = (downloaded / (1024 * 1024)).toFixed(1);
        const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
        console.log(`[asr] ${name}：${pct}%（${mb} / ${totalMb} MB）`);
      }
    }
  });

  try {
    await pipeline(nodeStream, createWriteStream(tempPath));
    console.log(`[asr] 下載完成：${name}`);
    return tempPath;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  loadEnv();
  // 用法：npm run download:asr [-- sensevoice|qwen3]；未指定時依 ASR_PROVIDER 決定
  const spec = selectAsrModelSpec(process.argv[2], process.env.ASR_PROVIDER);
  const dir = resolvePersonaPath(process.env[spec.dirEnv]?.trim() || spec.defaultDir);
  console.log(`[asr] 目標模型：${spec.label}（${spec.repo}）`);
  await mkdir(dir, { recursive: true });
  const markerPath = path.join(dir, ASR_MODEL_SOURCE_MARKER);
  const existingFiles: string[] = [];
  for (const name of spec.files) {
    if (await fileExists(path.join(dir, name))) existingFiles.push(name);
  }
  const plan = planAsrModelDownload({ marker: await readMarker(markerPath), existingFiles }, spec.repo, spec.files);
  if (plan.upToDate) {
    console.log(`[asr] 模型已是最新來源（${spec.repo}），略過下載：${dir}`);
    return;
  }
  if (existingFiles.length > 0 && plan.reason !== "missing-files") {
    console.log("[asr] 目錄中的模型來源不明或為舊版，將重新下載並覆蓋。");
  }

  // 先把全部檔案下載成 .part，全數成功後才逐一覆蓋，避免出現「新 tokens + 舊模型」的混搭
  const staged: Array<{ name: string; tempPath: string; targetPath: string }> = [];
  try {
    for (const name of spec.files) {
      const targetPath = path.join(dir, name);
      const tempPath = await downloadToPart(`${spec.baseUrl}/${name}`, targetPath);
      staged.push({ name, tempPath, targetPath });
    }
  } catch (error) {
    await Promise.all(staged.map((item) => rm(item.tempPath, { force: true }).catch(() => undefined)));
    throw error;
  }

  // 開始覆蓋前先移除標記：覆蓋中途失敗時目錄會被視為未完成，下次執行整組重來
  await rm(markerPath, { force: true });
  for (const item of staged) {
    try {
      await rename(item.tempPath, item.targetPath);
    } catch {
      // 多半是執行中的大肥魚鎖住舊模型檔（EPERM／EBUSY）；保留 .part 不刪
      throw new Error(`無法覆蓋 ${item.name}，請先停止大肥魚後重跑 ${spec.downloadCommand}`);
    }
  }
  // 全部檔案就位後才寫入來源標記
  await writeFile(markerPath, `${spec.repo}\n`, "utf8");
  console.log(`[asr] 模型就緒：${dir}`);
}

main().catch((error: unknown) => {
  console.error("[asr] 下載失敗：", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
