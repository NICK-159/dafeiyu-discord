import { timed } from "./threads-timing.js";
import { renderVideoUrls, videoUrls } from "./threads-video.js";
import { idPattern, userPattern } from "./tools/threads-reader.js";

import { downloadAlbum, MAX_THREADS_PHOTOS, type PhotoMedia } from "./threads-images.js";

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

export function parsePublicThread(html: string, code: string, onMedia?: (media: Media) => void) {
  const posts = new Posts();
  collectPosts(html, posts);
  const root = Array.from(posts.values()).find(m => m.code === code);
  if (root && onMedia) {
    onMedia(root);
    ancestry(posts, root).parents.forEach(onMedia);
  }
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
           (m.media_type === 1 || m.media_type === 2 || m.media_type === 8) && !m.caption?.text)) {
        posts.set(m.pk, m);
        onPost?.(m);
      }
      const children = Object.values(node);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
}

const parentId = (m: Media) => String(m.text_post_app_info?.reply_to_post_id ?? "").split("_")[0]!;

// 只沿明確的回覆關係回溯，不採用頁面排序或推薦內容。
function ancestry(posts: Posts, root: Media) {
  const parents: Media[] = [];
  const visited = new Set([root.pk]);
  let id = parentId(root);
  while (id && parents.length < 5 && !visited.has(id)) {
    const parent = posts.get(id);
    if (!parent) return { parents, missing: true };
    visited.add(id);
    parents.push(parent);
    id = parentId(parent);
  }
  return { parents, missing: false };
}

function linkedPosts(posts: Posts, code: string, onlyRoot = false) {
  const root = Array.from(posts.values()).find(p => p.code === code);
  if (!root) return [];
  const parents = onlyRoot ? [] : ancestry(posts, root).parents;
  const linked = new Map([[root.pk!, root]]);
  for (let depth = 0; !onlyRoot && depth < 5; depth++) {
    const before = linked.size;
    for (const [id, item] of posts) {
      const parent = parentId(item);
      if (linked.has(parent) && !parents.includes(item)) linked.set(id, item);
    }
    if (linked.size === before) break;
  }
  if (!onlyRoot && !parents.length && linked.size === 1 && root.text_post_app_info?.direct_reply_count !== 0) return [];
  const ids = root.id && posts.continuations.get(root.id);
  const followups = ids ? Array.from(ids).filter(id => id !== root.pk && linked.get(id)?.user?.username === root.user?.username) : [];
  const ordered = [root, ...parents.reverse(), ...followups.map(id => linked.get(id)!),
    ...Array.from(linked.values()).filter(m => m !== root && !followups.includes(m.pk!))];
  return ordered.slice(0, 11 + parents.length).map(m => {
    const parent = onlyRoot ? undefined : posts.get(parentId(m));
    const username = m.user!.username!;
    return {
      id: m.code!, username, text: m.caption?.text?.slice(0, 700) ?? "",
      level: m === root ? "post" : parents.includes(m) ? "ancestor" : followups.includes(m.pk!) ? "continuation" : parent === root ? "reply" : "nested",
      groupId: parent && parent !== root && ordered.includes(parent) ? parent.code : undefined,
      permalink: "https://www.threads.com/@" + username + "/post/" + m.code,
      timestamp: m.taken_at && Number.isFinite(m.taken_at) ? new Date(m.taken_at * 1000).toISOString() : undefined,
    };
  });
}

// 同一串共用下載額度，優先指定貼文，其次由近到遠。各層與留言讀取並行。
export function previewJobs(request = fetch, render = renderVideoUrls) {
  let photos = MAX_THREADS_PHOTOS, videos = 3;
  const jobs = new Map<string, Promise<{ album: Awaited<ReturnType<typeof downloadAlbum>>; storyboard: string | undefined }>>();
  function add(m: Media) {
    if (!m.code || jobs.has(m.code)) return;
    const count = (Array.isArray(m.carousel_media) ? m.carousel_media : [m]).filter(x => x?.media_type === 1).length;
    const urls = videoUrls(m);
    if (!count && !urls.length) return;
    const album = photos && count ? downloadAlbum(m, request, photos) : undefined;
    photos = Math.max(0, photos - count);
    const frames = videos && urls.length ? render(urls).catch(() => undefined) : undefined;
    if (frames) videos--;
    jobs.set(m.code, Promise.all([album, frames]).then(([album, storyboard]) => ({ album, storyboard })));
  }
  async function attach(rows: ReturnType<typeof linkedPosts>) {
    await Promise.all(rows.map(async row => {
      const result = await jobs.get(row.id);
      if (result?.album) Object.assign(row, { album: result.album });
      if (result?.storyboard) Object.assign(row, { storyboard: result.storyboard });
    }));
  }
  return { add, attach };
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
  const jobs = previewJobs(request, render);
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
          if (preview && !onlyRoot) jobs.add(m);
        });
        pending = pending.slice(end + 9);
        if (root) {
          if (onlyRoot) return true;
          const { parents, missing } = ancestry(posts, root);
          if (preview) parents.forEach(jobs.add);
          if (missing) continue;
          const count = root.text_post_app_info?.direct_reply_count;
          const rows = linkedPosts(posts, code);
          // 大量留言可能先於作者續文抵達，保留後續 JSON。
          if (rows.length >= 11 + parents.length && (!root.id || rows.some(r => r.level === "continuation"))) return true;
          if (Number.isSafeInteger(count) && count! >= 0 &&
              rows.filter(r => r.level === "reply" || r.level === "continuation").length >= count!) return true;
        }
      }
    } finally { await reader.cancel(); }
  });
  if (!complete) return [];
  const rows = await timed("parse", async () => linkedPosts(posts, code, onlyRoot));
  await jobs.attach(rows);
  return rows;
}
