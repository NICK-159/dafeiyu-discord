import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const maxBytes = 128 * 1024;
const validJpeg = (b: Buffer) => b.length <= maxBytes && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

async function load(dir: string, id: string, online: boolean, request: typeof fetch) {
  const file = path.join(dir, id + ".jpg");
  try {
    if ((await stat(file)).size <= maxBytes) {
      const cached = await readFile(file);
      if (validJpeg(cached)) return cached.toString("base64");
    }
  } catch { /* 沒有可用快取 */ }
  if (!online) return;

  // 只接受固定來源的公開縮圖，禁止重新導向，不傳遞任何舞台或瀏覽器憑證。
  const response = await request("https://i.ytimg.com/vi/" + id + "/mqdefault.jpg", {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (!response.ok || !response.body || response.headers.get("content-type")?.split(";")[0] !== "image/jpeg" ||
      Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  const image = Buffer.concat(chunks);
  if (!validJpeg(image)) return;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(file, image);
  } catch { /* 唯讀環境仍可顯示本次封面 */ }
  return image.toString("base64");
}

/** 同一支影片的觀眾共用讀取工作，失敗時留在預設圖，不在每次進度更新重試。 */
export function createSongThumbnailLoader(dir: string, online: boolean, request = fetch) {
  const pending = new Map<string, Promise<string | undefined>>();
  return async (id: string) => {
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return;
    const previous = pending.get(id);
    if (previous) return previous;
    const task = load(dir, id, online, request).catch(() => undefined).finally(() => pending.delete(id));
    pending.set(id, task);
    return task;
  };
}
