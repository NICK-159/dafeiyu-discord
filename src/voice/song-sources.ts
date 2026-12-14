import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { SongError } from "./song-error.js";

type Track = { videoId: string; title: string };

async function digest(file: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(file, { signal })) hash.update(data);
  return hash.digest("hex");
}

// 使用 FFmpeg 產出的 float32 雙聲道 data 區塊，避免把 WAV 標頭算進 360 秒上限。
export async function inputSeconds(file: string) {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf);
    for (let i = 12; i + 8 <= bytesRead;) {
      const n = buf.readUInt32LE(i + 4);
      if (buf.toString("ascii", i, i + 4) === "data") {
        if (i + 8 + n > (await handle.stat()).size || n % 8) throw new SongError("decode");
        const seconds = n / (48000 * 8);
        if (seconds < 1 || seconds > 360) throw new SongError("length");
        return seconds;
      }
      i += 8 + n + n % 2;
    }
    throw new SongError("decode");
  } finally { await handle.close(); }
}

export class SongSources {
  constructor(private readonly root: string) {}

  // Windows 檔名不區分大小寫，影片 ID 則有區分。
  private directory(id: string) {
    return path.join(this.root, Buffer.from(id).toString("hex"));
  }

  private async metadata(id: string): Promise<(Track & { sha256: string }) | undefined> {
    const dir = this.directory(id);
    try {
      const meta = JSON.parse(await readFile(path.join(dir, "metadata.json"), "utf8"));
      if (meta.videoId !== id || typeof meta.title !== "string" || !meta.title.trim() || !/^[a-f0-9]{64}$/.test(meta.sha256)) throw new SongError("storage");
      return meta;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(dir)) return;
      throw new SongError("storage");
    }
  }

  async lookup(id: string): Promise<Track | undefined> {
    const meta = await this.metadata(id);
    return meta && { videoId: id, title: meta.title };
  }

  // 舊原曲可能沒有查詢索引，只用本機的確切歌名比對。
  async byTitle(title: string) {
    if (!existsSync(this.root)) return;
    const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{22}$/.test(entry.name)) continue;
      const id = Buffer.from(entry.name, "hex").toString("utf8");
      const song = await this.lookup(id).catch(() => undefined);
      if (song && normalize(song.title) === normalize(title)) return song;
    }
  }

  async restore(id: string, target: string, signal: AbortSignal) {
    const dir = this.directory(id);
    const meta = await this.metadata(id);
    if (!meta) return false;
    try {
      await copyFile(path.join(dir, "source"), target);
      if (await digest(target, signal) !== meta.sha256) throw new SongError("storage");
      return true;
    } catch {
      signal.throwIfAborted();
      throw new SongError("storage");
    }
  }

  async save(song: Track, source: string, duration: number, signal: AbortSignal) {
    // 暫存於本次工作目錄，完成後一次發布整個目錄，失敗由 render 的 finally 清理。
    const staging = path.join(path.dirname(source), "saving");
    try {
      const sha256 = await digest(source, signal);
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await mkdir(staging, { mode: 0o700 });
      await rename(source, path.join(staging, "source"));
      await writeFile(path.join(staging, "metadata.json"), JSON.stringify({
        videoId: song.videoId, title: song.title, duration, sha256,
      }));
      signal.throwIfAborted();
      await rename(staging, this.directory(song.videoId));
    } catch {
      signal.throwIfAborted();
      throw new SongError("storage");
    }
  }
}
