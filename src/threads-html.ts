// 只讀取公開頁面內的 JSON，不執行內嵌程式，不把推薦貼文當成留言。
type Media = {
  code?: string;
  pk?: string;
  user?: { username?: string };
  caption?: { text?: string };
  taken_at?: number;
  text_post_app_info?: { reply_to_post_id?: string; direct_reply_count?: number };
};

export function parsePublicThread(html: string, code: string) {
  const posts = new Map<string, Media>();
  for (const match of html.matchAll(/<script\b[^>]*\btype="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    const json = match[1]!;
    if (!json.includes('"code"')) continue;
    const stack: unknown[] = [];
    try { stack.push(JSON.parse(json)); } catch { continue; }
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const m = node as Media;
      if (typeof m.pk === "string" && /^\d+$/.test(m.pk) &&
          typeof m.code === "string" && /^[\w-]{1,48}$/.test(m.code) &&
          typeof m.user?.username === "string" && /^[\w.]{1,30}$/.test(m.user.username) &&
          typeof m.caption?.text === "string" && m.caption.text.trim()) {
        posts.set(m.pk, m);
      }
      const children = Object.values(node);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  const root = Array.from(posts.values()).find(p => p.code === code);
  if (!root) return [];
  const linked = new Map([[root.pk!, root]]);
  for (let depth = 0; depth < 5; depth++) {
    const before = linked.size;
    for (const [id, item] of posts) {
      const parent = String(item.text_post_app_info?.reply_to_post_id ?? "").split("_")[0]!;
      if (linked.has(parent)) linked.set(id, item);
    }
    if (linked.size === before) break;
  }
  if (linked.size === 1 && root.text_post_app_info?.direct_reply_count !== 0) return [];
  return Array.from(linked.values()).slice(0, 11).map(m => {
    const parent = linked.get(String(m.text_post_app_info?.reply_to_post_id ?? "").split("_")[0]!);
    const username = m.user!.username!;
    return {
      id: m.code!, username, text: m.caption!.text!.slice(0, 700),
      level: m === root ? "post" : parent === root ? "reply" : "nested",
      groupId: parent && parent !== root ? parent.code : undefined,
      permalink: "https://www.threads.com/@" + username + "/post/" + m.code,
      timestamp: m.taken_at && Number.isFinite(m.taken_at) ? new Date(m.taken_at * 1000).toISOString() : undefined,
    };
  });
}
