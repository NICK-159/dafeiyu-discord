import { timed } from "./threads-timing.js";
import { spawn } from "node:child_process";
import type { Page } from "playwright";

const limit = 24 * 1024 * 1024;

export function videoSource(raw: string) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.port && !u.username && !u.password &&
      /\.(fbcdn\.net|cdninstagram\.com)$/.test(u.hostname) && /\.mp4$/i.test(u.pathname);
  } catch { return false; }
}

// 只從指定公開貼文的結構化資料取影片，不接受呼叫端傳入媒體網址。
export async function storyboard(page: Page, id: string) {
  const urls = await timed("media-scan", () => page.evaluate(code => {
    function find(value: unknown): string[] {
      if (!value || typeof value !== "object") return [];
      const row = value as Record<string, unknown>;
      if (row.code === code && Array.isArray(row.video_versions)) {
        return row.video_versions.filter(v => typeof v?.url === "string")
          .sort((a,b) => a.width - b.width).map(v => v.url as string);
      }
      for (const child of Object.values(row)) {
        const result = find(child);
        if (result.length) return result;
      }
      return [];
    }
    for (const script of Array.from(document.querySelectorAll('script[type="application/json"]'))) {
      try {
        const result = find(JSON.parse(script.textContent ?? ""));
        if (result.length) return result;
      } catch { /* 略過非貼文資料 */ }
    }
    return [];
  }, id));
  return renderVideoUrls(urls);
}

export async function renderVideoUrls(urls: string[]) {
  const url = urls.find(videoSource);
  if (!url) return;
  const bytes = await timed("video-download", () => download(url));
  if (bytes) return timed("frames", () => renderFrames(bytes));
}

async function download(url: string) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6000) });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > limit ||
      !/^video\/mp4\b/i.test(res.headers.get("content-type") ?? "")) {
    await res.body?.cancel();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) return;
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks);
}

export async function renderFrames(data: Buffer) {
  // MP4 movie header，版本 1 的時間欄位是 64 位元。
  const offset = data.indexOf("mvhd");
  if (offset < 0 || data.toString("ascii",4,8) !== "ftyp" || offset + 36 > data.length) return;
  const wide = data[offset + 4] === 1;
  const scale = data.readUInt32BE(offset + (wide ? 24 : 16));
  const duration = (wide ? Number(data.readBigUInt64BE(offset + 28)) : data.readUInt32BE(offset + 20)) / scale;
  if (!(duration > 0 && duration <= 90)) return;
  return new Promise<string | undefined>((resolve) => {
    const filter = "fps=" + (6 / duration) +
      ",scale=320:240:force_original_aspect_ratio=decrease,pad=320:240:(ow-iw)/2:(oh-ih)/2,tile=3x2";
    const proc = spawn("ffmpeg", ["-nostdin","-v","error","-protocol_whitelist","pipe",
      "-threads","2","-f","mov","-i","pipe:0","-an","-vf",filter,"-frames:v","1",
      "-f","image2pipe","-vcodec","mjpeg","pipe:1"], {
      windowsHide: true, timeout: 6000, stdio: ["pipe","pipe","ignore"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    const out: Buffer[] = [];
    proc.on("error", () => resolve(undefined));
    proc.stdin.on("error", () => {});
    proc.stdout.on("data", chunk => out.push(chunk));
    proc.on("close", code => resolve(code === 0 && out.length ? Buffer.concat(out).toString("base64") : undefined));
    proc.stdin.end(data);
  });
}
