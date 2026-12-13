/// <reference lib="dom" />
import { timed, markStage } from "./threads-timing.js";
import { readPublicPost, parsePublicThread, previewJobs } from "./threads-html.js";
import { storyboard } from "./threads-video.js";
import { chromium, type Page } from "playwright";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Lookup } from "./threads-http.js";

const origin = "https://www.threads.com";

export function allowedRead(method: string, type: string, url: URL, target: string) {
  if (method !== "GET" || url.protocol !== "https:" || url.username || url.password) return false;
  if (type === "document") return url.href === target && url.origin === origin;
  if (type === "xhr") return url.origin === origin && /^\/ajax\/bootloader-endpoint\/?$/.test(url.pathname);
  return (type === "stylesheet" || type === "script") && url.origin === "https://static.cdninstagram.com";
}

export function canonicalPage(lookup: Lookup, raw: string) {
  const url = new URL(raw);
  if (url.origin !== origin || url.username || url.password || url.hash) return false;
  if (raw === origin + lookup.path) return true;
  if (lookup.kind === "search") {
    return (
      url.pathname === "/search/" &&
      url.searchParams.getAll("q").length === 1 &&
      url.searchParams.get("q")?.toLowerCase() ===
        new URL(origin + lookup.path).searchParams.get("q")?.toLowerCase() &&
      [...url.searchParams.keys()].every((k) => ["q", "serp_type", "tag_id"].includes(k))
    );
  }
  if (lookup.kind === "trending") return url.pathname === "/search/" && !url.search;
  if (!["post", "replies", "conversation"].includes(lookup.kind) || url.search || !lookup.value) return false;
  return /^\/(?:t|@[\w.]+\/post)\/([\w-]+)\/?$/.exec(url.pathname)?.[1] === lookup.value;
}

export function postContent(parts: string[]) {
  // 只排除連續的播放器提示，保留作者單獨提到錯誤訊息的文字。
  const body: string[] = [];
  let unavailable = false;
  for (let i = 0; i < parts.length; i++) {
    if (
      /^(?:很抱歉，播放此影片時發生問題。|Sorry, we're having trouble playing this video\.)$/i.test(parts[i]!) &&
      /^(?:瞭解詳情|了解詳情|Learn more)$/i.test(parts[i + 1] ?? "")
    ) {
      unavailable = true;
      i++;
    } else {
      body.push(parts[i]!.replace(/\n(?:翻譯|See translation)$/i, "").trim());
    }
  }
  return {
    text: body.join(" ").slice(0, 700),
    ...(unavailable ? { mediaNote: "Reader 未讀取影片畫面。僅依文字回答，勿推斷作者或其他人播放失敗。" } : {}),
  };
}

async function navigate(page: Page, lookup: Lookup, htmlOnly = false) {
  const target = origin + lookup.path;
  const setup = performance.now();
  const context = page.context();
  // Playwright route 不會逐次攔截重新導向，只允許同一筆查詢的官方標準網址。
  const session = await context.newCDPSession(page);
  session.on("Fetch.requestPaused", (event) => {
    const requestId = event.requestId;
    const status = event.responseStatusCode ?? 0;
    let allowed = false;
    try {
      const location = event.responseHeaders?.find((h) => h.name.toLowerCase() === "location");
      allowed =
        event.resourceType === "Document" &&
        !!location &&
        canonicalPage(lookup, new URL(location.value, event.request.url).href);
    } catch {
      /* 無效網址一律拒絕 */
    }
    const action =
      status >= 300 && status < 400 && status !== 304 && !allowed
        ? session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        : session.send("Fetch.continueRequest", { requestId });
    void action.catch(() => {});
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const req = route.request();
    try {
      if (
        (!htmlOnly || req.resourceType() === "document") &&
        allowedRead(req.method(), req.resourceType(), new URL(req.url()), target) &&
        (req.resourceType() !== "document" || req.frame() === page.mainFrame())
      ) {
        return await route.continue();
      }
    } catch {
      /* 逾時或頁面關閉時拒絕轉送 */
    }
    await route.abort().catch(() => {});
  });
  markStage("page-setup", setup);
  let last = performance.now();
  const redirects: number[] = [];
  // 在導覽完成後統一記錄，避免事件回呼脫離本次查詢的非同步脈絡。
  const onRequest = (req: import("playwright").Request) => {
    if (req.isNavigationRequest() && req.redirectedFrom() && req.frame() === page.mainFrame()) redirects.push(performance.now());
  };
  page.on("request", onRequest);
  try {
    return await page.goto(target, { waitUntil: "commit", timeout: htmlOnly ? 4000 : 15000 });
  } finally {
    page.off("request", onRequest);
    for (const next of redirects) {
      markStage("redirect", last, next);
      last = next;
    }
    markStage("response-wait", last);
  }
}

export async function readPage(page: Page, lookup: Lookup) {
  const target = origin + lookup.path;
  const res = await navigate(page, lookup);
  if (!res?.ok() || !canonicalPage(lookup, page.url())) return [];
  const kind = lookup.kind;
  if (kind === "status") {
    await page
      .locator('a[href="/activity"],input[type=password],a[href="/login"]')
      .first()
      .waitFor({ state: "attached", timeout: 7000 })
      .catch(() => {});
    const active = await page.locator('a[href="/activity"]').count();
    const login = await page.locator('input[type=password],a[href="/login"]').count();
    return [{ session: active ? "active" : login ? "login_required" : "unknown" }];
  }
  if (kind === "trending") {
    await page.locator('a[href*="trend_fbid="]').first()
      .waitFor({ state: "attached", timeout: 4000 }).catch(() => {});
    return page.evaluate(() => {
      const selector = 'a[href*="trend_fbid="]';
      let section = Array.from(document.querySelectorAll("span,h1,h2,h3,[role=heading]")).find((el) =>
        /^(最新趨勢話題|熱門話題|熱門主題|Trending topics|Trending now|Trending on Threads)$/i.test(el.textContent?.trim() ?? ""),
      )?.parentElement;
      // 只讀標題附近的趨勢連結，排除同頁的近期搜尋與追蹤參數。
      for (let depth = 0; section && depth < 6; depth++, section = section.parentElement) {
        const links = section.querySelectorAll<HTMLAnchorElement>(selector);
        if (!links.length) continue;
        const topics = new Set<string>();
        for (const link of Array.from(links)) {
          const url = new URL(link.href);
          const topic = url.searchParams.get("q")?.trim();
          if (link.getClientRects().length && url.origin === location.origin && /^\/search\/?$/.test(url.pathname)
            && url.searchParams.get("trend_fbid") && topic && topic.length <= 100) topics.add(topic);
        }
        return Array.from(topics).slice(0,6).map(topic => ({
          topic, permalink: "https://www.threads.com/search?q=" + encodeURIComponent(topic),
        }));
      }
      return [];
    });
  }
  await page
    .locator("[data-pressable-container] time, [role=region] time")
    .first()
    .waitFor({ state: "attached", timeout: 8000 })
    .catch(() => {});
  await page
    .locator("[data-pressable-container] time")
    .nth(3)
    .waitFor({ state: "attached", timeout: 3500 })
    .catch(() => {});
  if (kind === "profile") {
    const description = await page
      .locator('meta[property="og:description"]')
      .first()
      .getAttribute("content", { timeout: 1500 });
    return description
      ? [{ username: lookup.value, description: description.slice(0, 400), permalink: target }]
      : [];
  }
  const thread = kind === "conversation" || kind === "replies" || kind === "post";
  if (thread && kind !== "post") {
    await page
      .locator("[data-pressable-container] time")
      .nth(9)
      .waitFor({ state: "attached", timeout: 2000 })
      .catch(() => {});
    const more = page
      .getByRole("button", { name: /^(顯示回覆|显示回复|Show replies|View replies)$/i })
      .first();
    if (
      (await more.count()) &&
      (await more.evaluate((el) => !el.closest("a,form,[data-pressable-container]")))
    ) {
      // 固定節點並確認純展開按鈕，避免畫面更新後點到其他操作。
      await more.evaluate((el) => {
        if (
          el.isConnected &&
          !el.closest("a,form,[data-pressable-container]") &&
          /^(顯示回覆|显示回复|Show replies|View replies)$/i.test(el.textContent?.trim() ?? "")
        ) {
          (el as HTMLElement).click();
        }
      });
      await page.waitForTimeout(600);
    }
  }
  const rows = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll<HTMLElement>("[data-pressable-container]"));
    if (!items.length) items.push(...Array.from(document.querySelectorAll<HTMLElement>("[role=region]")));
    return items.flatMap((el) => {
      const time = el.querySelector("time");
      const link = time?.closest<HTMLAnchorElement>('a[href*="/post/"]');
      const match = link?.pathname.match(/^\/@([\w.]+)\/post\/([\w-]+)\/?$/);
      if (!link || !match || link.origin !== location.origin || !el.getClientRects().length) return [];
      const parts = Array.from(el.querySelectorAll<HTMLElement>("span[dir=auto]"))
        .filter(
          (s) =>
            !s.closest("a,time,[role=button]") &&
            !s.parentElement?.closest("span[dir=auto]") &&
            !s.parentElement?.parentElement?.querySelector("time") &&
            s.getClientRects().length,
        )
        .map((s) => s.innerText.trim())
        .filter(Boolean);
      // 公開版常把同一串的回覆放在相鄰容器，未揭露確切父子關係。
      const group = el.parentElement?.parentElement;
      const first = group?.querySelector("[data-pressable-container]");
      const threadHead =
        first && first !== el && group?.childElementCount !== items.length
          ? first
              .querySelector("time")
              ?.closest<HTMLAnchorElement>("a")
              ?.pathname.match(/\/post\/([\w-]+)/)?.[1]
          : undefined;
      return [
        {
          threadHead,
          id: match[2]!,
          username: match[1]!,
          parts,
          timestamp: time?.dateTime,
          permalink: link.origin + link.pathname,
          x: el.getBoundingClientRect().x,
        },
      ];
    });
  });
  const seen = new Set<string>();
  const root = rows.find((row) => row.id === lookup.value);
  if (thread && (!root || rows[0]?.id !== root.id)) return [];
  return rows
    .flatMap(({ x, threadHead, parts, ...metadata }) => {
      const post = { ...metadata, ...postContent(parts) };
      if (seen.has(post.id)) return [];
      seen.add(post.id);
      if (kind === "posts" && post.username.toLowerCase() !== lookup.value?.toLowerCase()) return [];
      if (!thread) return [{ ...post, level: "post" }];
      const groupId = threadHead && threadHead !== root!.id && seen.has(threadHead) ? threadHead : undefined;
      const level = post.id === root!.id ? "post" : groupId || x > root!.x + 15 ? "nested" : "reply";
      if ((kind === "post" && level !== "post") || (kind === "replies" && level !== "reply")) return [];
      return [{ ...post, level, groupId }];
    })
    .slice(0, thread ? 40 : 10);
}

// 公開查詢共用程序，每次使用全新隔離的無登入工作階段。
let browser: import("playwright").Browser | undefined;
async function fastRead(lookup: Lookup, env: NodeJS.ProcessEnv) {
  if (!browser?.isConnected()) browser = await timed("browser-launch", () => chromium.launch({ channel: "chromium", headless: true, env }));
  const start = performance.now();
  const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block", acceptDownloads: false });
  const timeout = setTimeout(() => void context.close().catch(() => {}), 19000);
  try {
    const page = await context.newPage();
    markStage("browser-context", start);
    const res = await navigate(page, lookup, true);
    if (!res?.ok() || !canonicalPage(lookup, page.url())) return [];
    const html = await timed("html-body", () => res.text());
    const jobs = previewJobs();
    const rows = await timed("parse", async () => parsePublicThread(html, lookup.value!, lookup.preview ? jobs.add : undefined));
    await jobs.attach(rows);
    if (rows.length && lookup.preview && !("storyboard" in rows[0]!)) {
      await page.waitForLoadState("domcontentloaded", {timeout: 2000});
      const jpeg = await storyboard(page, lookup.value!).catch(() => undefined);
      if (jpeg) Object.assign(rows[0]!, { storyboard: jpeg });
    }
    return rows;
  } finally {
    clearTimeout(timeout);
    await timed("cleanup", () => context.close());
  }
}

export async function readThreads(lookup: Lookup): Promise<unknown[]> {
  const discovery = lookup.background && lookup.kind === "search";
  const personal = lookup.kind === "status" || lookup.kind === "feed" || lookup.kind === "trending" || discovery;
  const profile = personal ? join(homedir(), ".dafeiyu", "threads", "profile") : "";
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(HOME|PATH|USERPROFILE|LOCALAPPDATA|APPDATA|TMP|TEMP|SYSTEMROOT|WINDIR|LANG|LD_LIBRARY_PATH)$/i.test(
        k,
      ),
    ),
  );
  if (lookup.fast && lookup.author && lookup.value && (lookup.kind === "conversation" || lookup.kind === "post")) {
    const rows = await readPublicPost(lookup.author, lookup.value, !!lookup.preview, {
      onlyRoot: lookup.kind === "post",
    }).catch(() => []);
    if (rows.length || lookup.background) return rows;
  }
  if (lookup.fast && lookup.kind === "conversation" && lookup.value) {
    // 僅替換首次公開導覽的路徑，保留短碼驗證。帳號改名或取得失敗仍以原路徑回退。
    const direct = lookup.author ? { ...lookup, path: "/@" + lookup.author + "/post/" + lookup.value } : lookup;
    const rows = await fastRead(direct, env).catch(() => []);
    if (rows.length) return rows;
  }
  return timed("fallback", () => fullRead(lookup, profile, env));
}

async function fullRead(lookup: Lookup, profile: string, env: NodeJS.ProcessEnv) {
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    env,
  });
  const timer = setTimeout(() => void context.close().catch(() => {}), 25000);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const rows = await readPage(page, lookup);
    // 登入搜尋只定位貼文。摘要的文字及留言須另以未登入的公開頁面取得。
    if (lookup.background && (lookup.kind === "search" || lookup.kind === "feed")) {
      return rows.flatMap(row => "id" in row && "username" in row ? [{ id: row.id, username: row.username }] : []).slice(0, 10);
    }
    if (lookup.preview && lookup.kind === "conversation" && lookup.value && rows.length) {
      const jpeg = await storyboard(page, lookup.value).catch(() => undefined);
      if (jpeg) Object.assign(rows[0]!, { storyboard: jpeg });
    }
    return rows;
  } finally {
    clearTimeout(timer);
    await context.close();
  }
}
