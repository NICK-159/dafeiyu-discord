import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const day = 86400000;
const valid = /^[0-9a-f]{32}$/;
const directory = root => join(root, "data", "studio", "trace-previews");
const file = (root, id) => join(directory(root), id + ".jpg");
const decoders = { "image/jpeg": "mjpeg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

// 只解碼本輪的內嵌圖片，拒絕外部網址。重編碼去除原檔中繼資料。
function thumbnail(bytes, decoder) {
  return new Promise(resolve => {
    const child = spawn("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
      "-threads", "1", "-max_pixels", "32000000", "-f", "image2pipe", "-c:v", decoder, "-i", "pipe:0",
      "-frames:v", "1", "-vf", "scale=960:960:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-map_metadata", "-1", "-threads", "1", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
      { windowsHide: true, timeout: 5000, stdio: ["pipe", "pipe", "ignore"],
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    const chunks = [];
    child.on("error", () => resolve(null));
    child.stdin.on("error", () => {});
    child.stdout.on("data", b => chunks.push(b));
    child.on("close", code => resolve(code === 0 && chunks.length ? Buffer.concat(chunks) : null));
    child.stdin.end(bytes);
  });
}

export async function cleanPreviews(root) {
  const dir = directory(root);
  const names = await readdir(dir).catch(() => []);
  const entries = [];
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.jpg$/.test(name)) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info) entries.push({ path, time: info.mtimeMs, size: info.size });
  }
  let size = 0;
  for (const item of entries.sort((a,b) => b.time - a.time)) {
    size += item.size;
    if (Date.now() - item.time >= day || size > 128 * 1024 * 1024) await unlink(item.path).catch(() => {});
  }
}

export async function readPreview(root, id) {
  if (!valid.test(id)) return;
  const path = file(root, id);
  try {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs < day && info.size <= 1024 * 1024) return await readFile(path);
  } catch { /* 尚在產生或已清除 */ }
}

export function previewWriter(root) {
  const queue = [];
  let queuedBytes = 0;
  let running = 0;
  function drain() {
    while (running < 2 && queue.length) {
      running++;
      const job = queue.shift();
      job().catch(() => {}).finally(() => {
        running--;
        drain();
        if (!running) void cleanPreviews(root);
      });
    }
  }
  return (messages) => {
    const previews = [];
    if (!Array.isArray(messages)) return previews;
    for (const msg of messages) {
      if (msg?.role !== "user" || !Array.isArray(msg.content)) continue;
      let videos = msg.content.reduce((count, p) => count + (p?.type === "text" && typeof p.text === "string"
        ? (p.text.match(/第(?:一|\d+)張是影片六格抽樣/g)?.length ?? 0) : 0), 0);
      for (const part of msg.content) {
        if (queue.length >= 32 || previews.length >= 20) break;
        let data = part?.type === "image_url" ? part.image_url?.url : part?.type === "file" ? part.data :
          part?.type === "image" ? part.image : null;
        if (data instanceof Uint8Array && data.length <= 8 * 1024 * 1024) data = Buffer.from(data).toString("base64");
        if (typeof data !== "string" || data.length > 12 * 1024 * 1024) continue;
        const prefix = /^data:(image\/(?:jpeg|png|webp|gif));base64,/i.exec(data);
        const mime = prefix?.[1]?.toLowerCase() ?? part.mediaType;
        if (typeof mime !== "string") continue;
        const encoded = data.slice(prefix?.[0].length ?? 0);
        if (!Object.hasOwn(decoders, mime) || !/^[A-Za-z0-9+/]+=*$/.test(encoded)) continue;
        if (queuedBytes + encoded.length > 32 * 1024 * 1024) break;
        queuedBytes += encoded.length;
        const id = randomUUID().replaceAll("-", "");
        previews.push({ id, kind: videos > 0 ? "frames" : "photo" });
        if (videos > 0) videos--;
        queue.push(async () => {
          queuedBytes -= encoded.length;
          const jpeg = await thumbnail(Buffer.from(encoded, "base64"), decoders[mime]);
          if (!jpeg || jpeg.length > 1024 * 1024) return;
          await mkdir(directory(root), { recursive: true, mode: 0o700 });
          await writeFile(file(root, id), jpeg, { mode: 0o600, flag: "wx" });
        });
      }
    }
    if (previews.length) setImmediate(drain);
    return previews;
  };
}
