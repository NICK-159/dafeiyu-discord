import { createWriteStream } from "node:fs";
import { access, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadEnv, resolvePersonaPath } from "../config.js";

const DEFAULT_BASE_URL =
  "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09/resolve/main";

const FILES = ["tokens.txt", "model.int8.onnx"] as const;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function downloadFile(url: string, targetPath: string): Promise<void> {
  if (await fileExists(targetPath)) {
    console.log(`[asr] 已存在，略過：${path.basename(targetPath)}`);
    return;
  }
  console.log(`[asr] 正在下載 ${path.basename(targetPath)}…`);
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
        console.log(`[asr] ${path.basename(targetPath)}：${pct}%（${mb} / ${totalMb} MB）`);
      }
    }
  });

  try {
    await pipeline(nodeStream, createWriteStream(tempPath));
    await rename(tempPath, targetPath);
    console.log(`[asr] 下載完成：${path.basename(targetPath)}`);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function main(): Promise<void> {
  loadEnv();
  const dir = resolvePersonaPath(process.env.ASR_MODEL_DIR?.trim() || "data/models/sense-voice");
  await mkdir(dir, { recursive: true });
  for (const name of FILES) {
    await downloadFile(`${DEFAULT_BASE_URL}/${name}`, path.join(dir, name));
  }
  console.log(`[asr] 模型就緒：${dir}`);
}

main().catch((error: unknown) => {
  console.error("[asr] 下載失敗：", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
