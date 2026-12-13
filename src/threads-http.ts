import { collectTimings, type Timing } from "./threads-timing.js";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { idPattern, userPattern, validQuery } from "./tools/threads-reader.js";

export type Lookup = {
  kind: "feed" | "status" | "trending" | "search" | "profile" | "posts" | "post" | "replies" | "conversation";
  path: string;
  value?: string;
  preview?: boolean;
  fast?: boolean;
  background?: boolean;
  author?: string;
};

export function parseLookup(raw: string): Lookup | null {
  if (raw === "/threads/status") return { kind: "status", path: "/" };
  if (raw === "/threads/feed") return { kind: "feed", path: "/" };
  if (raw === "/threads/trending") return { kind: "trending", path: "/search" };
  const search = /^\/threads\/search\?q=([^&#?]+)$/.exec(raw);
  if (search) {
    const q = new URLSearchParams("q=" + search[1]).get("q")!.trim();
    if (validQuery(q)) return { kind: "search", path: "/search?q=" + encodeURIComponent(q) };
  }
  const post = /^\/threads\/posts\/([^/]+)(?:\/(replies|conversation|preview))?$/.exec(raw);
  if (post && idPattern.test(post[1]!)) {
    if (post[2] === "preview") return { kind: "conversation", path: "/post/" + post[1], value: post[1], preview: true };
    const kind = post[2] === "replies" || post[2] === "conversation" ? post[2] : "post";
    return { kind, path: "/post/" + post[1], value: post[1] };
  }
  const user = /^\/threads\/users\/([^/]+)(\/posts)?$/.exec(raw);
  if (user && userPattern.test(user[1]!)) {
    return { kind: user[2] ? "posts" : "profile", path: "/@" + user[1], value: user[1] };
  }
  return null;
}

export function readerServer(key: string, read: (lookup: Lookup) => Promise<unknown[]>,
  build?: { version: string; installed?: () => string }) {
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(key)) throw new Error("需要設定有效的 THREADS_READER_KEY");
  const expected = Buffer.from("Bearer " + key);
  let busy = false, profileBusy = false, backgroundReads = 0;
  const server = createServer(async (req, res) => {
    const timings: Timing[] = [];
    function reply(status: number, result: object) {
      if (timings.length) res.setHeader("X-Threads-Timing", JSON.stringify(timings));
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(result));
    }
    if (req.method !== "GET") return reply(405, { error: "read_only" });
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
      return reply(401, { error: "unauthorized" });
    if (req.url === "/threads/health") {
      const expectedVersion = req.headers["x-threads-expected-version"];
      const health = { service: "threads-reader", version: build?.version };
      // 只有已驗證的本機啟動器要求更新，且磁碟上的版本確實已改變，才自行退場。
      if (build?.installed && expectedVersion && expectedVersion !== build.version) {
        try {
          if (expectedVersion !== build.installed()) return reply(409, health);
        } catch { return reply(409, health); }
        if (busy || profileBusy || backgroundReads) return reply(200, { ...health, updating: "busy" });
        res.setHeader("Connection", "close");
        reply(200, { ...health, updating: "closing" });
        server.close();
        return;
      }
      return reply(200, health);
    }
    const discover = req.url === "/threads/discover" && req.headers["x-threads-background"] === "trends";
    const lookup = parseLookup(discover ? "/threads/feed" : req.url ?? "");
    if (!lookup) return reply(400, { error: "invalid_lookup" });
    if (lookup.kind === "conversation" && req.headers["x-threads-preview"] === "post") lookup.fast = true;
    const author = req.headers["x-threads-author"];
    if ((lookup.fast || lookup.kind === "post") && typeof author === "string" && userPattern.test(author)) {
      lookup.author = author;
      lookup.fast = true;
    }
    // 背景搜尋獨佔登入設定檔；匿名讀取只用原生 HTTP，不阻塞前景貼文。
    const background = req.headers["x-threads-background"] === "trends";
    const publicRead = background && lookup.kind === "conversation" && lookup.fast && lookup.author && !lookup.preview;
    if (background && !discover && !publicRead && lookup.kind !== "trending" && lookup.kind !== "search")
      return reply(400, { error: "invalid_background_lookup" });
    if (background) lookup.background = true;
    if (publicRead && req.headers["x-threads-media"] === "sample") lookup.preview = true;
    const profile = ["trending", "status", "feed"].includes(lookup.kind) || (background && lookup.kind === "search");
    if ((profile && profileBusy) || (publicRead && backgroundReads >= 3) || (!background && busy))
      return reply(429, { error: "busy" });
    if (profile) profileBusy = true;
    if (publicRead) backgroundReads++;
    if (!background) busy = true;
    try {
      const data = await (lookup.fast ? collectTimings(timings, () => read(lookup)) : read(lookup));
      if (!data.length) return reply(503, { error: "unavailable" });
      reply(200, { data, partial: lookup.kind !== "status" });
    } catch {
      reply(503, { error: "unavailable" });
    } finally {
      if (profile) profileBusy = false;
      if (publicRead) backgroundReads--;
      if (!background) busy = false;
    }
  });
  return server;
}
