import { detectImageMimeFromBytes, readBoundedBytes } from "./core/vision.js";
import { timed } from "./threads-timing.js";

export const MAX_THREADS_PHOTOS = 16;

type Candidate = { url: string; width: number; height: number };
export type PhotoMedia = {
  media_type?: number;
  image_versions2?: { candidates?: Candidate[] };
  carousel_media?: PhotoMedia[];
};
export type Photo = { index: number; dataUrl: string };
export type Album = {
  total: number;
  photos: Photo[];
  storyboardUrl?: string;
  ancestors?: { label: string; album: Album }[];
};

function select(media: PhotoMedia, target: number) {
  const list = media.image_versions2?.candidates;
  if (!Array.isArray(list) || !list[0]) return;
  const aspect = list[0].width / list[0].height;
  return list.filter(c => c?.width > 0 && c.height > 0 && typeof c.url === "string" &&
    Math.abs(c.width / c.height / aspect - 1) < 0.03)
    .sort((a, b) => Math.abs(a.width - target) - Math.abs(b.width - target))[0]?.url;
}

export function downloadAlbum(root: PhotoMedia, request = fetch, limit = MAX_THREADS_PHOTOS): Promise<Album | undefined> | undefined {
  const items = Array.isArray(root.carousel_media) ? root.carousel_media : [root];
  const images = items.filter(m => m?.media_type === 1);
  if (!images.length) return;
  return timed("image-download", async () => {
    const signal = AbortSignal.timeout(3000);
    const photos: Photo[] = [];
    const queue = images.slice(0, limit).map((item, i) => ({
      index: i + 1, url: select(item, images.length > 4 ? 320 : 640),
    }));
    async function worker() {
      while (queue.length && !signal.aborted) {
        const { index, url } = queue.shift()!;
        if (!url) continue;
        try {
          const u = new URL(url);
          if (u.protocol !== "https:" || u.username || u.password || u.port ||
              !/\.(fbcdn\.net|cdninstagram\.com)$/.test(u.hostname)) continue;
          const res = await request(u.href, { redirect: "error", signal });
          if (!res.ok) { await res.body?.cancel(); continue; }
          const bytes = await readBoundedBytes(res, 1024 * 1024);
          if (!bytes) { await res.body?.cancel().catch(() => {}); continue; }
          const mime = detectImageMimeFromBytes(bytes);
          if (!mime || !["image/jpeg", "image/png", "image/webp"].includes(mime)) continue;
          photos.push({ index, dataUrl: "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64") });
        } catch { /* 個別圖片失敗時保留其他圖片與原文 */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    return { total: images.length, photos: photos.sort((a, b) => a.index - b.index) };
  }).catch(() => undefined);
}
