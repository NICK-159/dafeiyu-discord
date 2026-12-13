import { timed } from "./threads-timing.js";
import { renderVideoUrls } from "./threads-video.js";
import { idPattern, userPattern } from "./tools/threads-reader.js";

import { downloadAlbum, type PhotoMedia } from "./threads-images.js";

// 只讀取公開頁面內的 JSON，不執行內嵌程式，不把推薦貼文當成留言。
type Media = PhotoMedia & {
  id?: string;
  code?: string;
  video_versions?: { url?: string; width?: number }[];
  pk?: string;
  user?: { username?: string };
  caption?: { text?: string };
  taken_at?: number;
  text_post_app_info?: { linked_inline_media?: Media; reply_to_post_id?: string; direct_reply_count?: number; self_thread?: { posts?: { edges?: { node?: Media }[] } } };
};

class Posts extends Map<string, Media> {
  readonly continuations = new Map<string, Set<string>>();
}

export function parsePublicThread(html: string, code: string, onRoot?: (media: Media) => void) {
  const posts = new Posts();
  collectPosts(html, posts);
  const root = Array.from(posts.values()).find(m => m.code === code);
  if (root) onRoot?.(root);
  return linkedPosts(posts, code);
}

function collectPosts(html: string, posts: Posts, onPost?: (m: Media) => void) {
  for (const match of html.matchAll(/<script\b[^>]*\btype="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    const json = match[1]!;
    if (!json.includes('"code"')) continue;
    const stack: unknown[] = [];
    try { stack.push(JSON.parse(json)); } catch { continue; }
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const m = node as Media;
      const edges = m.text_post_app_info?.self_thread?.posts?.edges;
      if (typeof m.id === "string" && Array.isArray(edges)) {
        const ids = posts.continuations.get(m.id) ?? new Set<string>();
        for (const edge of edges) if (edge?.node?.pk) ids.add(edge.node.pk);
        posts.continuations.set(m.id, ids);
      }
      if (typeof m.pk === "string" && /^\d+$/.test(m.pk) &&
          typeof m.code === "string" && /^[\w-]{1,48}$/.test(m.code) &&
          typeof m.user?.username === "string" && /^[\w.]{1,30}$/.test(m.user.username) &&
          ((typeof m.caption?.text === "string" && m.caption.text.trim()) ||
           (m.media_type === 1 || m.media_type === 8) && !m.caption?.text)) {
        posts.set(m.pk, m);
        onPost?.(m);
      }
      const children = Object.values(node);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
}

function linkedPosts(posts: Posts, code: string, onlyRoot = false) {
  const root = Array.from(posts.values()).find(p => p.code === code);
  if (!root) return [];
  const linked = new Map([[root.pk!, root]]);
  for (let depth = 0; !onlyRoot && depth < 5; depth++) {
    const before = linked.size;
    for (const [id, item] of posts) {
      const parent = String(item.text_post_app_info?.reply_to_post_id ?? "").split("_")[0]!;
      if (linked.has(parent)) linked.set(id, item);
    }
    if (linked.size === before) break;
  }
  if (!onlyRoot && linked.size === 1 && root.text_post_app_info?.direct_reply_count !== 0) return [];
  const ids = root.id && posts.continuations.get(root.id);
  const followups = ids ? Array.from(ids).filter(id => id !== root.pk && linked.get(id)?.user?.username === root.user?.username) : [];
  const ordered = [root, ...followups.map(id => linked.get(id)!),
    ...Array.from(linked.values()).filter(m => m !== root && !followups.includes(m.pk!))];
  return ordered.slice(0, 11).map(m => {
    const parent = linked.get(String(m.text_post_app_info?.reply_to_post_id ?? "").split("_")[0]!);
    const username = m.user!.username!;
    return {
      id: m.code!, username, text: m.caption?.text?.slice(0, 700) ?? "",
      level: m === root ? "post" : followups.includes(m.pk!) ? "continuation" : parent === root ? "reply" : "nested",
      groupId: parent && parent !== root ? parent.code : undefined,
      permalink: "https://www.threads.com/@" + username + "/post/" + m.code,
      timestamp: m.taken_at && Number.isFinite(m.taken_at) ? new Date(m.taken_at * 1000).toISOString() : undefined,
    };
  });
}

// 只讀固定來源的公開 HTML。以完整 script 為單位解析，影片與後續留言下載並行。
export async function readPublicPost(author: string, code: string, preview: boolean,
  { onlyRoot = false, request = fetch, render = renderVideoUrls }: { onlyRoot?: boolean; request?: typeof fetch; render?: typeof renderVideoUrls } = {}) {
  if (!userPattern.test(author) || !idPattern.test(code)) return [];
  const url = "https://www.threads.com/@" + author + "/post/" + code;
  const res = await timed("native-http", () => request(url, {
    method: "GET", redirect: "manual", signal: AbortSignal.timeout(3500),
    headers: { Accept: "text/html", "Accept-Language": "zh-TW,zh;q=0.9" },
  }));
  const limit = 5 * 1024 * 1024;
  if (res.status !== 200 || !res.body || !/^text\/html\b/i.test(res.headers.get("content-type") ?? "") ||
      Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
    return [];
  }
  const posts = new Posts();
  let album: ReturnType<typeof downloadAlbum>;
  let frames: Promise<string | undefined> | undefined;
  let root: Media | undefined;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const complete = await timed("html-body", async () => {
    let size = 0, pending = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return true;
        size += value.byteLength;
        if (size > limit) return false;
        pending += decoder.decode(value, { stream: true });
        const end = pending.lastIndexOf("</script>");
        if (end < 0) continue;
        collectPosts(pending.slice(0, end + 9), posts, m => {
          if (m.code !== code) return;
          root = m;
          if (preview && !onlyRoot) album ??= downloadAlbum(m, request);
          if (!preview || onlyRoot || frames) return;
          // 只取原文及它直接嵌入的媒體，不掃描留言、推薦貼文或外部連結。
          const versions = [m, m.text_post_app_info?.linked_inline_media]
            .flatMap(item => Array.isArray(item?.video_versions) ? item.video_versions : []);
          const urls = versions.filter(v => typeof v?.url === "string")
            .sort((a, b) => (a.width ?? 0) - (b.width ?? 0)).map(v => v.url!);
          if (urls.length) frames = render(urls).catch(() => undefined);
        });
        pending = pending.slice(end + 9);
        if (root) {
          if (onlyRoot) return true;
          const count = root.text_post_app_info?.direct_reply_count;
          const rows = linkedPosts(posts, code);
          // 大量留言可能先於作者續文抵達，保留後續 JSON。
          if (rows.length >= 11 && (!root.id || rows.some(r => r.level === "continuation"))) return true;
          if (Number.isSafeInteger(count) && count! >= 0 &&
              rows.filter(r => r.level === "reply" || r.level === "continuation").length >= count!) return true;
        }
      }
    } finally { await reader.cancel(); }
  });
  if (!complete) return [];
  const rows = await timed("parse", async () => linkedPosts(posts, code, onlyRoot));
  const [jpeg, images] = await Promise.all([frames, album]);
  if (images && rows.length) Object.assign(rows[0]!, { album: images });
  if (jpeg && rows.length) Object.assign(rows[0]!, { storyboard: jpeg });
  return rows;
}
