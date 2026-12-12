export interface ImageInput {
  dataUrl: string;
  mimeType: string;
  filename: string;
}

export interface AttachmentCandidate {
  url: string;
  name?: string | null;
  contentType?: string | null;
  size?: number | null;
}

export interface CollectImagesOptions {
  maxImages: number;
  maxImageBytes: number;
  downloadTimeoutMs: number;
  allowedHosts?: ReadonlySet<string>;
}

export interface CollectImagesResult {
  images: ImageInput[];
  notices: string[];
  totalFound: number;
}

const DEFAULT_ALLOWED_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

const SUPPORTED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const EXT_TO_MIME = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

/** 由 Content-Type 或副檔名正規化圖片 MIME；不支援則回傳 null。 */
export function resolveImageMime(contentType?: string | null, filename?: string | null): string | null {
  if (contentType) {
    const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const normalized = base === "image/jpg" ? "image/jpeg" : base;
    if (SUPPORTED_MIMES.has(normalized)) return normalized;
  }
  if (filename) {
    const clean = filename.split("?")[0]?.toLowerCase() ?? "";
    for (const [ext, mime] of EXT_TO_MIME) {
      if (clean.endsWith(ext)) return mime;
    }
  }
  return null;
}

/** 粗判附件是否像是圖片（用於偵測未支援的圖片格式或未開啟視覺時的提示）。 */
export function isImageLikeAttachment(attachment: AttachmentCandidate): boolean {
  if (resolveImageMime(attachment.contentType, attachment.name) !== null) return true;
  const base = attachment.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return base.startsWith("image/");
}

/** 檢查二進位檔頭是否符合 PNG / JPEG / GIF / WEBP 簽章，防止偽裝檔案。 */
export function detectImageMimeFromBytes(buf: Uint8Array): string | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function isAllowedImageUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  return allowedHosts.has(parsed.hostname.toLowerCase());
}

export async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) return null;
    return new Uint8Array(ab);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * 收集、驗證並下載 Discord 訊息中的圖片附件（先處理本次訊息，再補被回覆訊息的圖片）。
 * 嚴格限制來源網域、格式、檔案大小、張數與下載逾時。
 */
export async function collectDiscordImages(
  primary: readonly AttachmentCandidate[],
  referenced: readonly AttachmentCandidate[],
  options: CollectImagesOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<CollectImagesResult> {
  const allowedHosts = options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
  const maxMbLabel = Math.round((options.maxImageBytes / (1024 * 1024)) * 10) / 10;
  const candidates = [...primary, ...referenced].filter(isImageLikeAttachment);
  const images: ImageInput[] = [];
  const notices: string[] = [];
  const seenUrls = new Set<string>();
  let skippedOverflow = 0;

  for (const item of candidates) {
    if (seenUrls.has(item.url)) continue;
    seenUrls.add(item.url);

    if (images.length >= options.maxImages) {
      skippedOverflow += 1;
      continue;
    }

    const filename = item.name?.trim() || "image";
    const declaredMime = resolveImageMime(item.contentType, filename);
    if (!declaredMime) {
      notices.push(`圖片「${filename}」格式不支援（僅支援 PNG、JPEG、WebP、GIF）`);
      continue;
    }

    if (!isAllowedImageUrl(item.url, allowedHosts)) {
      notices.push(`圖片「${filename}」來源不受允許，已略過`);
      continue;
    }

    if (typeof item.size === "number" && item.size > options.maxImageBytes) {
      notices.push(`圖片「${filename}」超過 ${maxMbLabel} MB 上限，已略過`);
      continue;
    }

    try {
      const response = await fetchImpl(item.url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(options.downloadTimeoutMs),
      });
      if (!response.ok) {
        notices.push(`圖片「${filename}」下載失敗（HTTP ${response.status}）`);
        continue;
      }
      const bytes = await readBoundedBytes(response, options.maxImageBytes);
      if (!bytes) {
        notices.push(`圖片「${filename}」超過 ${maxMbLabel} MB 上限，已略過`);
        continue;
      }
      const detectedMime = detectImageMimeFromBytes(bytes);
      if (!detectedMime) {
        notices.push(`圖片「${filename}」內容不是有效的圖片檔，已略過`);
        continue;
      }
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      images.push({
        dataUrl: `data:${detectedMime};base64,${base64}`,
        mimeType: detectedMime,
        filename,
      });
    } catch {
      notices.push(`圖片「${filename}」下載逾時或無法讀取`);
    }
  }

  if (skippedOverflow > 0) {
    notices.push(`每次最多同時看 ${options.maxImages} 張圖，另有 ${skippedOverflow} 張已略過`);
  }

  return { images, notices, totalFound: seenUrls.size };
}
