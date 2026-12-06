import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type OverlayState = "idle" | "listening" | "thinking" | "speaking";

export interface OverlaySnapshot {
  state: OverlayState;
  speaker: string;
  userText: string;
  replyText: string;
  updatedAt: number;
}

export interface OverlayUpdate {
  state: OverlayState;
  speaker?: string;
  userText?: string;
  replyText?: string;
}

export interface OverlayServerOptions {
  host: string;
  port: number;
  fadeMs: number;
  onLog?: (message: string) => void;
}

const MAX_DISPLAY_CHARS = 180;

function clipDisplayText(raw: string | undefined): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_DISPLAY_CHARS) return compact;
  return `${compact.slice(0, MAX_DISPLAY_CHARS - 1)}…`;
}

/** 產出供 OBS 瀏覽器來源使用的透明背景 HTML（僅使用 textContent，防止 XSS）。 */
export function renderOverlayHtml(fadeMs: number): string {
  const safeFadeMs = Math.max(1000, Math.min(60000, Math.floor(fadeMs)));
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>大肥魚 OBS 即時字幕</title>
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif;
  }
  .stage {
    position: fixed;
    left: 28px;
    right: 28px;
    bottom: 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  .card {
    max-width: 960px;
    width: 100%;
    box-sizing: border-box;
    padding: 16px 22px;
    border-radius: 18px;
    background: rgba(15, 31, 56, 0.84);
    border: 2px solid rgba(125, 211, 252, 0.72);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
    color: #f8fafc;
    opacity: 0;
    transform: translateY(10px);
    transition: opacity 220ms ease, transform 220ms ease;
  }
  .card.visible {
    opacity: 1;
    transform: translateY(0);
  }
  .header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 6px;
    font-size: 16px;
    font-weight: 700;
    letter-spacing: 0.5px;
  }
  .badge {
    display: inline-block;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 13px;
    background: #38bdf8;
    color: #082f49;
  }
  .badge[data-state="thinking"] { background: #fbbf24; color: #451a03; }
  .badge[data-state="listening"] { background: #4ade80; color: #052e16; }
  .badge[data-state="idle"] { background: #94a3b8; color: #0f172a; }
  .heard {
    font-size: 15px;
    color: #bae6fd;
    margin-bottom: 6px;
    line-height: 1.4;
  }
  .reply {
    font-size: 28px;
    font-weight: 700;
    line-height: 1.45;
    color: #ffffff;
    text-shadow: 0 2px 6px rgba(0, 0, 0, 0.55);
    word-break: break-word;
  }
</style>
</head>
<body>
  <div class="stage">
    <div id="card" class="card">
      <div class="header">
        <span>大肥魚</span>
        <span id="badge" class="badge" data-state="idle">待機</span>
      </div>
      <div id="heard" class="heard" hidden></div>
      <div id="reply" class="reply"></div>
    </div>
  </div>
  <script>
    const FADE_MS = ${safeFadeMs};
    const STATE_LABELS = {
      idle: "待機",
      listening: "聆聽中",
      thinking: "思考中",
      speaking: "說話中",
    };
    const card = document.getElementById("card");
    const badge = document.getElementById("badge");
    const heard = document.getElementById("heard");
    const reply = document.getElementById("reply");
    let fadeTimer = null;

    function applySnapshot(data) {
      if (fadeTimer) {
        clearTimeout(fadeTimer);
        fadeTimer = null;
      }
      const state = STATE_LABELS[data.state] ? data.state : "idle";
      badge.dataset.state = state;
      badge.textContent = STATE_LABELS[state];

      if (data.userText) {
        heard.hidden = false;
        heard.textContent = (data.speaker ? data.speaker + "：" : "") + data.userText;
      } else {
        heard.hidden = true;
        heard.textContent = "";
      }

      reply.textContent = data.replyText || (state === "thinking" ? "……" : "");

      const hasContent = Boolean(data.replyText || data.userText || state !== "idle");
      if (hasContent) {
        card.classList.add("visible");
        if (state === "idle") {
          fadeTimer = setTimeout(() => card.classList.remove("visible"), FADE_MS);
        }
      } else {
        card.classList.remove("visible");
      }
    }

    const es = new EventSource("/events");
    es.onmessage = (event) => {
      try {
        applySnapshot(JSON.parse(event.data));
      } catch {}
    };
  </script>
</body>
</html>`;
}

/**
 * OBS 透明即時字幕與狀態疊加伺服器（Node 內建 HTTP + SSE，預設僅綁定 127.0.0.1）。
 */
export class OverlayServer {
  private server: Server | null = null;
  private readonly clients = new Set<ServerResponse>();
  private snapshot: OverlaySnapshot = {
    state: "idle",
    speaker: "",
    userText: "",
    replyText: "",
    updatedAt: Date.now(),
  };
  private actualPort: number;

  constructor(private readonly options: OverlayServerOptions) {
    this.actualPort = options.port;
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[overlay] ${message}`);
  }

  get url(): string {
    return `http://${this.options.host}:${this.actualPort}`;
  }

  getSnapshot(): OverlaySnapshot {
    return { ...this.snapshot };
  }

  update(patch: OverlayUpdate): void {
    this.snapshot = {
      state: patch.state,
      speaker: patch.speaker !== undefined ? clipDisplayText(patch.speaker) : this.snapshot.speaker,
      userText: patch.userText !== undefined ? clipDisplayText(patch.userText) : this.snapshot.userText,
      replyText: patch.replyText !== undefined ? clipDisplayText(patch.replyText) : this.snapshot.replyText,
      updatedAt: Date.now(),
    };
    const payload = `data: ${JSON.stringify(this.snapshot)}\n\n`;
    for (const res of [...this.clients]) {
      try {
        res.write(payload);
      } catch {
        this.clients.delete(res);
      }
    }
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve();
    const html = renderOverlayHtml(this.options.fadeMs);

    return new Promise((resolve, reject) => {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const pathname = (req.url ?? "/").split("?")[0];
        if (pathname === "/health") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true, state: this.snapshot.state, updatedAt: this.snapshot.updatedAt }));
          return;
        }
        if (pathname === "/events") {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          });
          res.write(`data: ${JSON.stringify(this.snapshot)}\n\n`);
          this.clients.add(res);
          req.on("close", () => {
            this.clients.delete(res);
          });
          return;
        }
        if (pathname === "/" || pathname === "/index.html") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(html);
          return;
        }
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("Not Found");
      });

      const onError = (error: Error): void => {
        reject(error);
      };
      server.once("error", onError);
      server.listen(this.options.port, this.options.host, () => {
        server.off("error", onError);
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          this.actualPort = addr.port;
        }
        this.server = server;
        this.log(`OBS 透明即時字幕頁已啟動：${this.url}（僅綁定 ${this.options.host}）`);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const res of [...this.clients]) {
      try {
        res.end();
      } catch {
        // 忽略
      }
    }
    this.clients.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
