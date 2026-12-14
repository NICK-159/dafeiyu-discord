import { playerMarkup, playerScript, playerStyle } from "./player-page.js";

export interface ActivityPageRenderOptions {
  clientId: string;
  fadeMs: number;
  hasOfficialSdkVendor: boolean;
  hasLive2dVendor: boolean;
  hasModel: boolean;
  allowDevPreview: boolean;
}

/**
 * 產出 Discord Activity 內嵌語音舞台頁面：
 * - 所有腳本與資源皆由同源（/.proxy/assets/...）提供，符合 Discord Activity CSP 規範不連外部 CDN
 * - 全部文字均以 textContent 渲染，防止 XSS
 * - 階段 1（動態舞台＋20Hz 嘴型波紋＋表情標籤＋即時字幕）開箱即用
 * - 階段 2（PixiJS + Live2D Cubism 4 完整模型、呼吸眨眼、對嘴、表情與 6 種肢體動作）於備妥模型與前端套件後自動啟用
 */
export function renderActivityHtml(options: ActivityPageRenderOptions): string {
  const safeFadeMs = Math.max(1000, Math.min(60000, Math.floor(options.fadeMs)));
  const bootstrapJson = JSON.stringify({
    clientId: options.clientId,
    fadeMs: safeFadeMs,
    hasOfficialSdkVendor: options.hasOfficialSdkVendor,
    hasLive2dVendor: options.hasLive2dVendor,
    hasModel: options.hasModel,
    allowDevPreview: options.allowDevPreview,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
<title>大肥魚語音舞台</title>
<style>
  :root {
    --bg-top: #071426;
    --bg-bottom: #0d2542;
    --accent: #38bdf8;
    --accent-soft: rgba(56, 189, 248, 0.22);
    --card-bg: rgba(11, 24, 44, 0.84);
    --card-border: rgba(125, 211, 252, 0.45);
    --text-main: #f8fafc;
    --text-sub: #bae6fd;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: radial-gradient(circle at 50% 25%, #12365f 0%, var(--bg-top) 72%);
    color: var(--text-main);
    font-family: "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .canvas-layer {
    position: fixed;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  #live2d-canvas {
    width: 100%;
    height: 100%;
    display: block;
  }
  .fallback-stage {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding-bottom: 140px;
    gap: 16px;
    transition: opacity 280ms ease;
  }
  .fallback-stage.hidden {
    opacity: 0;
    pointer-events: none;
  }
  .avatar-orb {
    position: relative;
    width: min(220px, 42vw);
    height: min(220px, 42vw);
    border-radius: 50%;
    background: radial-gradient(circle at 38% 30%, #38bdf8 0%, #1d4ed8 58%, #0f172a 100%);
    box-shadow: 0 0 42px rgba(56, 189, 248, 0.35), inset 0 0 28px rgba(255, 255, 255, 0.2);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    transition: transform 90ms ease-out;
  }
  .avatar-ring {
    position: absolute;
    inset: -14px;
    border-radius: 50%;
    border: 3px solid rgba(125, 211, 252, 0.5);
    opacity: 0.35;
    transform: scale(1);
    transition: transform 70ms linear, opacity 120ms ease;
  }
  .avatar-eyes {
    display: flex;
    gap: 38px;
    margin-bottom: 18px;
  }
  .avatar-eye {
    width: 18px;
    height: 24px;
    border-radius: 999px;
    background: #f8fafc;
    box-shadow: 0 0 12px rgba(255, 255, 255, 0.7);
    transform-origin: center;
    transition: transform 80ms ease;
  }
  .avatar-mouth {
    width: 34px;
    height: 10px;
    border-radius: 999px;
    background: #fda4af;
    box-shadow: 0 0 10px rgba(253, 164, 175, 0.6);
    transform-origin: center;
    transition: transform 45ms linear;
  }
  .fallback-hint {
    font-size: 13px;
    color: rgba(186, 230, 253, 0.75);
    background: rgba(15, 23, 42, 0.55);
    padding: 6px 14px;
    border-radius: 999px;
    border: 1px solid rgba(125, 211, 252, 0.25);
  }
  .topbar {
    position: fixed;
    top: 14px;
    left: 16px;
    right: 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    pointer-events: none;
    z-index: 20;
  }
  .pill-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pill {
    font-size: 13px;
    font-weight: 600;
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(11, 24, 44, 0.78);
    border: 1px solid rgba(125, 211, 252, 0.35);
    color: var(--text-sub);
    backdrop-filter: blur(8px);
  }
  .pill-btn {
    pointer-events: auto;
    cursor: pointer;
    font-family: inherit;
    transition: background 150ms ease, border-color 150ms ease;
  }
  .pill-btn:hover {
    background: rgba(30, 58, 108, 0.88);
    border-color: rgba(125, 211, 252, 0.75);
    color: #fff;
  }
  .pill.live { border-color: rgba(74, 222, 128, 0.65); color: #bbf7d0; }
  .pill.warn { border-color: rgba(251, 191, 36, 0.65); color: #fde68a; }
  .pill.err { border-color: rgba(248, 113, 113, 0.75); color: #fecaca; }
  .subtitle-dock {
    position: fixed;
    left: 20px;
    right: 20px;
    bottom: 20px;
    display: flex;
    justify-content: center;
    pointer-events: none;
    z-index: 20;
  }
  .subtitle-card {
    width: 100%;
    max-width: 960px;
    padding: 16px 22px;
    border-radius: 18px;
    background: var(--card-bg);
    border: 1.5px solid var(--card-border);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
    backdrop-filter: blur(10px);
    opacity: 0;
    transform: translateY(10px);
    transition: opacity 220ms ease, transform 220ms ease;
  }
  .subtitle-card.visible {
    opacity: 1;
    transform: translateY(0);
  }
  .sub-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 6px;
    font-size: 16px;
    font-weight: 700;
  }
  .state-badge {
    font-size: 13px;
    padding: 2px 10px;
    border-radius: 999px;
    background: #38bdf8;
    color: #082f49;
  }
  .state-badge[data-state="thinking"] { background: #fbbf24; color: #451a03; }
  .state-badge[data-state="listening"] { background: #4ade80; color: #052e16; }
  .state-badge[data-state="idle"] { background: #94a3b8; color: #0f172a; }
  .heard-line {
    font-size: 15px;
    color: var(--text-sub);
    margin-bottom: 6px;
    line-height: 1.4;
    white-space: pre-line;
  }
  .reply-line {
    font-size: clamp(20px, 2.8vw, 30px);
    font-weight: 700;
    line-height: 1.45;
    color: #ffffff;
    text-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
    word-break: break-word;
  }
  .error-banner {
    position: fixed;
    inset: 0;
    display: none;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(7, 20, 38, 0.88);
    z-index: 40;
  }
  .error-banner.visible { display: flex; }
  .error-box {
    max-width: 520px;
    padding: 22px 26px;
    border-radius: 16px;
    background: #0f172a;
    border: 1.5px solid rgba(248, 113, 113, 0.6);
    line-height: 1.6;
  }
  .error-title { font-size: 18px; font-weight: 700; margin-bottom: 8px; color: #fecaca; }
  .error-detail { font-size: 14px; color: #e2e8f0; }
${playerStyle}
</style>
</head>
<body>
  ${playerMarkup}
  <div class="canvas-layer">
    <canvas id="live2d-canvas" hidden></canvas>
  </div>

  <div id="fallback-stage" class="fallback-stage">
    <div id="avatar-orb" class="avatar-orb">
      <div id="avatar-ring" class="avatar-ring"></div>
      <div class="avatar-eyes">
        <div id="eye-l" class="avatar-eye"></div>
        <div id="eye-r" class="avatar-eye"></div>
      </div>
      <div id="avatar-mouth" class="avatar-mouth"></div>
    </div>
    <div id="fallback-hint" class="fallback-hint">大肥魚語音舞台</div>
  </div>

  <div class="topbar">
    <div class="pill-row">
      <span id="conn-pill" class="pill warn">連線中…</span>
      <span id="mode-pill" class="pill">舞台模式</span>
      <button id="view-toggle" type="button" class="pill pill-btn" hidden>切換全身</button>
    </div>
    <div id="expr-pills" class="pill-row"></div>
  </div>

  <div class="subtitle-dock">
    <div id="subtitle-card" class="subtitle-card">
      <div class="sub-header">
        <span>大肥魚</span>
        <span id="state-badge" class="state-badge" data-state="idle">待機</span>
      </div>
      <div id="heard-line" class="heard-line" hidden></div>
      <div id="reply-line" class="reply-line"></div>
    </div>
  </div>

  <div id="error-banner" class="error-banner">
    <div class="error-box">
      <div id="error-title" class="error-title">無法連線到大肥魚語音舞台</div>
      <div id="error-detail" class="error-detail"></div>
    </div>
  </div>

  <script>
    const BOOT = ${bootstrapJson};
    const STATE_LABELS = {
      idle: "待機",
      listening: "聆聽中",
      thinking: "思考中…",
      speaking: "說話中",
    };

    const els = {
      canvas: document.getElementById("live2d-canvas"),
      fallbackStage: document.getElementById("fallback-stage"),
      fallbackHint: document.getElementById("fallback-hint"),
      avatarOrb: document.getElementById("avatar-orb"),
      avatarRing: document.getElementById("avatar-ring"),
      eyeL: document.getElementById("eye-l"),
      eyeR: document.getElementById("eye-r"),
      avatarMouth: document.getElementById("avatar-mouth"),
      connPill: document.getElementById("conn-pill"),
      modePill: document.getElementById("mode-pill"),
      viewToggle: document.getElementById("view-toggle"),
      exprPills: document.getElementById("expr-pills"),
      subtitleCard: document.getElementById("subtitle-card"),
      stateBadge: document.getElementById("state-badge"),
      heardLine: document.getElementById("heard-line"),
      replyLine: document.getElementById("reply-line"),
      errorBanner: document.getElementById("error-banner"),
      errorTitle: document.getElementById("error-title"),
      errorDetail: document.getElementById("error-detail"),
    };

    const stageState = {
      room: null,
      lipSync: null,
      lipSyncLocalStart: 0,
      mouthOpen: 0,
      smoothedMouth: 0,
      activeExpressionFiles: [],
      activeExpressionData: new Map(),
      activeGesture: null,
      blinkState: { nextAt: performance.now() + 2800, startedAt: 0 },
      live2dModel: null,
      live2dApp: null,
      live2dReady: false,
      viewMode: "half",
      fadeTimer: null,
      ws: null,
      wsToken: "",
      reconnectTimer: null,
      // 連續「尚未 open 就關閉」的次數（例如握手 403）；僅在成功 open 後歸零。
      wsFailures: 0,
      // 授權／取得憑證失敗的連續次數；同樣僅在成功 open 後歸零。
      authFailures: 0,
      // 停止自動重連（連續失敗過多或已離開語音頻道），需關閉活動後重新開啟。
      reconnectStopped: false,
    };

    function getBasePath() {
      const path = window.location.pathname || "/";
      if (path.startsWith("/.proxy")) return "/.proxy";
      return "";
    }

    function apiUrl(subPath) {
      const base = getBasePath();
      return base + subPath;
    }

    function setConnStatus(text, kind) {
      els.connPill.textContent = text;
      els.connPill.className = "pill" + (kind ? " " + kind : "");
    }

    function showError(title, detail) {
      els.errorTitle.textContent = title;
      els.errorDetail.textContent = detail;
      els.errorBanner.classList.add("visible");
    }

    function hideError() {
      els.errorBanner.classList.remove("visible");
    }

    function loadScript(src) {
      return new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = src;
        script.async = false;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error("載入腳本失敗：" + src));
        document.head.appendChild(script);
      });
    }

    // 內建輕量 Discord Embedded iframe RPC 客戶端（在未額外下載官方 SDK 時仍可完成標準握手與授權）
    function createFallbackDiscordClient(clientId) {
      const params = new URLSearchParams(window.location.search);
      const frameId = params.get("frame_id") || "";
      const instanceId = params.get("instance_id") || "";
      const guildId = params.get("guild_id") || "";
      const channelId = params.get("channel_id") || "";
      if (!frameId || !instanceId) {
        throw new Error("缺少 Discord 活動參數，請從 Discord 的啟動活動或 /launch 重新開啟，勿直接開啟舞台網址。");
      }
      // 與官方 SDK 一致：彈出視窗的 RPC 位於 opener，而非 parent。
      const rpcSource = window.parent.opener || window.parent;
      const rpcOrigin = document.referrer ? new URL(document.referrer).origin : "*";
      const allowedOrigins = new Set([
        window.location.origin,
        "https://discord.com", "https://discordapp.com",
        "https://ptb.discord.com", "https://ptb.discordapp.com",
        "https://canary.discord.com", "https://canary.discordapp.com",
        "https://staging.discord.co", "https://pax.discord.com", "null",
      ]);
      const pending = new Map();
      let readyResolve = null;
      let handshakeSent = false;
      const readyPromise = new Promise((r) => { readyResolve = r; });

      window.addEventListener("message", (event) => {
        if (event.source !== rpcSource || !allowedOrigins.has(event.origin)) return;
        if (!Array.isArray(event.data) || event.data.length < 2) return;
        const [opcode, payload] = event.data;
        if (opcode === 1 && payload && payload.cmd === "DISPATCH" && payload.evt === "READY") {
          if (readyResolve) {
            readyResolve();
            readyResolve = null;
          }
          return;
        }
        if (opcode === 1 && payload && payload.nonce && pending.has(payload.nonce)) {
          const entry = pending.get(payload.nonce);
          pending.delete(payload.nonce);
          if (payload.evt === "ERROR") {
            entry.reject(new Error((payload.data && payload.data.message) || "Discord RPC 錯誤"));
          } else {
            entry.resolve(payload.data);
          }
        }
      });

      function sendCommand(cmd, args) {
        const nonce = crypto.randomUUID();
        return new Promise((resolve, reject) => {
          pending.set(nonce, { resolve, reject });
          rpcSource.postMessage([1, { cmd, args, nonce }], rpcOrigin);
          setTimeout(() => {
            if (pending.has(nonce)) {
              pending.delete(nonce);
              reject(new Error("Discord RPC 指令逾時：" + cmd));
            }
          }, 15000);
        });
      }

      return {
        guildId,
        channelId,
        instanceId,
        async ready() {
          if (!handshakeSent) {
            handshakeSent = true;
            rpcSource.postMessage(
            [0, { v: 1, encoding: "json", client_id: clientId, frame_id: frameId }],
            rpcOrigin,
            );
          }
          await readyPromise;
        },
        commands: {
          authorize(args) {
            return sendCommand("AUTHORIZE", args);
          },
          authenticate(args) {
            return sendCommand("AUTHENTICATE", args);
          },
        },
      };
    }

    async function createDiscordSdk(clientId) {
      if (BOOT.hasOfficialSdkVendor) {
        try {
          const mod = await import(apiUrl("/assets/vendor/discord-sdk.mjs"));
          if (mod && typeof mod.DiscordSDK === "function") {
            return new mod.DiscordSDK(clientId);
          }
        } catch (err) {
          console.warn("[activity] 載入官方 SDK 失敗，退回內建 RPC：", err);
        }
      }
      return createFallbackDiscordClient(clientId);
    }

    function renderRoomSubtitle(room) {
      if (!room) return;
      if (stageState.fadeTimer) {
        clearTimeout(stageState.fadeTimer);
        stageState.fadeTimer = null;
      }
      const st = room.state || "idle";
      els.stateBadge.dataset.state = st;
      els.stateBadge.textContent = STATE_LABELS[st] || st;

      if (room.userText) {
        const speakerText = room.speaker ? room.speaker + "：" : "";
        els.heardLine.textContent = speakerText + room.userText;
        els.heardLine.hidden = false;
      } else {
        els.heardLine.hidden = true;
      }

      if (room.replyText) {
        els.replyLine.textContent = room.replyText;
      } else if (st === "thinking") {
        els.replyLine.textContent = "思考中…";
      } else if (st === "listening") {
        els.replyLine.textContent = "正在聽大家說話…";
      } else {
        els.replyLine.textContent = "";
      }

      const hasContent = Boolean(room.replyText || room.userText || st !== "idle");
      if (hasContent) {
        els.subtitleCard.classList.add("visible");
        if (st === "idle") {
          stageState.fadeTimer = setTimeout(() => {
            els.subtitleCard.classList.remove("visible");
          }, BOOT.fadeMs);
        }
      } else {
        els.subtitleCard.classList.remove("visible");
      }

      // 更新右上角表情／動作狀態徽章
      els.exprPills.textContent = "";
      const names = Array.isArray(room.activeExpressions) ? room.activeExpressions : [];
      for (const name of names) {
        const tag = document.createElement("span");
        tag.className = "pill live";
        tag.textContent = "表情：" + name;
        els.exprPills.appendChild(tag);
      }
      if (room.activeGesture && room.activeGesture.name) {
        const gTag = document.createElement("span");
        gTag.className = "pill";
        gTag.textContent = "動作：" + room.activeGesture.name;
        els.exprPills.appendChild(gTag);
      }
    }

    async function loadExpressionFiles(files) {
      stageState.activeExpressionFiles = Array.isArray(files) ? files : [];
      for (const relFile of stageState.activeExpressionFiles) {
        if (stageState.activeExpressionData.has(relFile)) continue;
        try {
          const encoded = relFile.split("/").map(encodeURIComponent).join("/");
          const res = await fetch(
            apiUrl("/assets/model/" + encoded + "?token=" + encodeURIComponent(stageState.wsToken)),
            { credentials: "include" },
          );
          if (!res.ok) continue;
          const json = await res.json();
          if (json && Array.isArray(json.Parameters)) {
            stageState.activeExpressionData.set(relFile, json.Parameters);
          }
        } catch {
          // 單一表情檔失敗不影響主模型渲染
        }
      }
    }

    function computeGestureOffset(gesture, nowMs) {
      if (!gesture || !gesture.name) return null;
      const elapsedSec = (nowMs - gesture.startedAt) / 1000;
      if (elapsedSec < 0) return null;
      const side = gesture.side === -1 ? -1 : 1;
      const out = { angleX: 0, angleY: 0, angleZ: 0, eyeX: 0, eyeY: 0, brows: 0, scaleBoost: 0 };
      if (gesture.name === "點頭") {
        if (elapsedSec > 1.1) return null;
        const p = elapsedSec / 1.1;
        out.angleY = -18 * Math.sin(p * Math.PI) * Math.sin(p * Math.PI * 2);
        return out;
      }
      if (gesture.name === "搖頭") {
        if (elapsedSec > 1.25) return null;
        const p = elapsedSec / 1.25;
        out.angleX = 20 * side * Math.sin(p * Math.PI) * Math.sin(p * Math.PI * 3);
        return out;
      }
      if (gesture.name === "歪頭") {
        if (elapsedSec > 2.2) return null;
        const p = elapsedSec / 2.2;
        const env = p < 0.2 ? p / 0.2 : p > 0.78 ? (1 - p) / 0.22 : 1;
        out.angleZ = 22 * side * env;
        out.angleY = 4 * env;
        return out;
      }
      if (gesture.name === "湊近") {
        if (elapsedSec > 2.0) return null;
        const p = elapsedSec / 2.0;
        const env = p < 0.22 ? p / 0.22 : p > 0.75 ? (1 - p) / 0.25 : 1;
        out.scaleBoost = 0.08 * env;
        out.angleY = 5 * env;
        return out;
      }
      if (gesture.name === "嚇一跳") {
        if (elapsedSec > 1.05) return null;
        const p = elapsedSec / 1.05;
        const env = Math.exp(-p * 3.4) * Math.sin(Math.min(1, p * 4.5) * Math.PI * 0.5);
        out.angleY = 12 * env;
        out.brows = 0.45 * env;
        out.scaleBoost = 0.05 * env;
        return out;
      }
      if (gesture.name === "害羞") {
        if (elapsedSec > 2.2) return null;
        const p = elapsedSec / 2.2;
        const env = p < 0.2 ? p / 0.2 : p > 0.78 ? (1 - p) / 0.22 : 1;
        out.angleX = -16 * side * env;
        out.angleY = -8 * env;
        out.angleZ = 10 * side * env;
        out.eyeX = 0.65 * side * env;
        return out;
      }
      return null;
    }

    function sampleMouthOpen(nowMs) {
      const ls = stageState.lipSync;
      if (!ls || !Array.isArray(ls.values) || ls.values.length === 0) return 0;
      const elapsed = nowMs - stageState.lipSyncLocalStart;
      if (elapsed < 0) return 0;
      const idx = elapsed / ls.frameMs;
      const i0 = Math.floor(idx);
      if (i0 >= ls.values.length) {
        stageState.lipSync = null;
        return 0;
      }
      const v0 = ls.values[i0] || 0;
      const v1 = i0 + 1 < ls.values.length ? ls.values[i0 + 1] || 0 : 0;
      const frac = idx - i0;
      return v0 + (v1 - v0) * frac;
    }

    function computeBlinkValue(nowMs) {
      const b = stageState.blinkState;
      if (b.startedAt === 0 && nowMs >= b.nextAt) {
        b.startedAt = nowMs;
      }
      if (b.startedAt > 0) {
        const dt = nowMs - b.startedAt;
        if (dt < 140) {
          const closed = Math.sin((dt / 140) * Math.PI);
          return Math.max(0.05, 1 - closed);
        }
        b.startedAt = 0;
        b.nextAt = nowMs + 2400 + Math.random() * 3400;
      }
      return 1;
    }

    let baseModelScale = 1;
    let baseModelX = 0;
    let baseModelY = 0;

    function layoutLive2dModel(app, model) {
      if (!app || !model) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      app.renderer.resize(w, h);
      const naturalW = model.internalModel ? model.internalModel.originalWidth : model.width || 1000;
      const naturalH = model.internalModel ? model.internalModel.originalHeight : model.height || 1000;
      if (stageState.viewMode === "half") {
        baseModelScale = Math.min((w * 1.45) / naturalW, (h * 1.78) / naturalH);
        baseModelX = w * 0.5;
        baseModelY = h * 0.78;
      } else {
        baseModelScale = Math.min((w * 0.92) / naturalW, (h * 0.96) / naturalH);
        baseModelX = w * 0.5;
        baseModelY = h * 0.53;
      }
      model.anchor.set(0.5, 0.5);
      model.scale.set(baseModelScale);
      model.position.set(baseModelX, baseModelY);
    }

    if (els.viewToggle) {
      els.viewToggle.addEventListener("click", () => {
        stageState.viewMode = stageState.viewMode === "half" ? "full" : "half";
        els.viewToggle.textContent = stageState.viewMode === "half" ? "切換全身" : "切換半身";
        layoutLive2dModel(stageState.live2dApp, stageState.live2dModel);
      });
    }

    async function tryInitLive2d(modelInfo) {
      if (!modelInfo || !modelInfo.enabled || !modelInfo.entryFile || !BOOT.hasLive2dVendor) {
        els.modePill.textContent = "語音舞台模式";
        return;
      }
      try {
        await loadScript(apiUrl("/assets/vendor/live2dcubismcore.min.js"));
        await loadScript(apiUrl("/assets/vendor/pixi.min.js"));
        await loadScript(apiUrl("/assets/vendor/pixi-live2d-cubism4.min.js?v=cubism5mask2048"));
        if (!window.PIXI || !window.PIXI.live2d || !window.PIXI.live2d.Live2DModel) {
          throw new Error("PIXI.live2d 未就緒");
        }
        const app = new window.PIXI.Application({
          view: els.canvas,
          transparent: true,
          backgroundAlpha: 0,
          autoStart: true,
          antialias: true,
          resolution: Math.min(window.devicePixelRatio || 1, 2),
        });
        const encodedEntry = modelInfo.entryFile.split("/").map(encodeURIComponent).join("/");
        const modelUrl = apiUrl(
          "/assets/model/" + encodedEntry + "?token=" + encodeURIComponent(stageState.wsToken),
        );
        const model = await window.PIXI.live2d.Live2DModel.from(modelUrl, {
          autoInteract: false,
        });
        app.stage.addChild(model);
        stageState.live2dApp = app;
        layoutLive2dModel(app, model);
        window.addEventListener("resize", () => layoutLive2dModel(app, model));

        // 掛載於 updateNaturalMovements（在 physics.evaluate 與 coreModel.update 之前執行，
        // 讓頭髮、尾巴、耳朵物理與每幀嘴型／表情／6 種肢體動作立即生效且不被 loadParameters 覆蓋）
        const coreModel = model.internalModel && model.internalModel.coreModel;
        if (coreModel && typeof coreModel.setParameterValueById === "function") {
          const rawParamIds =
            coreModel._model && coreModel._model.parameters && coreModel._model.parameters.ids
              ? new Set(coreModel._model.parameters.ids)
              : null;
          const hasParam = (id) => (rawParamIds ? rawParamIds.has(id) : true);
          const useVbridgerHead = rawParamIds ? rawParamIds.has("AngleX") : false;
          const useVbridgerBody = rawParamIds ? rawParamIds.has("PositionX") : false;
          const hasJawOpen = rawParamIds ? rawParamIds.has("JawOpen") : false;

          model.internalModel.updateNaturalMovements = function patchedNaturalMovements() {
            const tNow = performance.now();
            const tSec = tNow / 1000;
            const breath = 0.5 + 0.5 * Math.sin(tSec * 1.9);
            const idleX = Math.sin(tSec * 0.72) * 5.0;
            const idleY = Math.sin(tSec * 0.96) * 2.8;
            const idleZ = Math.sin(tSec * 0.55) * 3.8;
            const blink = computeBlinkValue(tNow);
            const gOff = computeGestureOffset(stageState.activeGesture, tNow);
            const headX = idleX + (gOff ? gOff.angleX : 0);
            const headY = idleY + (gOff ? gOff.angleY : 0);
            const headZ = idleZ + (gOff ? gOff.angleZ : 0);

            coreModel.setParameterValueById("ParamBreath", breath);
            if (useVbridgerHead) {
              coreModel.setParameterValueById("AngleX", headX);
              coreModel.setParameterValueById("AngleY", headY);
              coreModel.setParameterValueById("AngleZ", headZ);
            } else {
              coreModel.setParameterValueById("ParamAngleX", headX);
              coreModel.setParameterValueById("ParamAngleY", headY);
              coreModel.setParameterValueById("ParamAngleZ", headZ);
            }
            if (useVbridgerBody) {
              coreModel.setParameterValueById("PositionX", headX * 0.45);
              if (hasParam("PositionY")) coreModel.setParameterValueById("PositionY", headY * 0.35);
              if (hasParam("PositionZ")) coreModel.setParameterValueById("PositionZ", headZ * 0.4);
            } else {
              coreModel.setParameterValueById("ParamBodyAngleX", headX * 0.35);
            }
            coreModel.setParameterValueById("ParamEyeLOpen", blink);
            coreModel.setParameterValueById("ParamEyeROpen", blink);
            if (gOff && (gOff.eyeX || gOff.eyeY)) {
              coreModel.setParameterValueById("ParamEyeBallX", gOff.eyeX);
              coreModel.setParameterValueById("ParamEyeBallY", gOff.eyeY);
            }
            if (gOff && gOff.brows) {
              if (hasParam("ParamBrowLY")) coreModel.setParameterValueById("ParamBrowLY", gOff.brows);
              if (hasParam("ParamBrowRY")) coreModel.setParameterValueById("ParamBrowRY", gOff.brows);
            }
            coreModel.setParameterValueById("ParamMouthOpenY", stageState.smoothedMouth);
            if (hasJawOpen) {
              coreModel.setParameterValueById("JawOpen", stageState.smoothedMouth * 0.65);
            }

            // 套用目前啟用中的 .exp3.json 表情參數
            for (const relFile of stageState.activeExpressionFiles) {
              const params = stageState.activeExpressionData.get(relFile);
              if (!params) continue;
              for (const p of params) {
                if (!p || !p.Id || typeof p.Value !== "number") continue;
                if (p.Blend === "Multiply" && typeof coreModel.getParameterValueById === "function") {
                  const cur = coreModel.getParameterValueById(p.Id);
                  coreModel.setParameterValueById(p.Id, cur * p.Value);
                } else if (p.Blend === "Add" && typeof coreModel.getParameterValueById === "function") {
                  const cur = coreModel.getParameterValueById(p.Id);
                  coreModel.setParameterValueById(p.Id, cur + p.Value);
                } else {
                  coreModel.setParameterValueById(p.Id, p.Value);
                }
              }
            }

            if (gOff && gOff.scaleBoost) {
              model.scale.set(baseModelScale * (1 + gOff.scaleBoost));
            } else {
              model.scale.set(baseModelScale);
            }
          };
        }

        stageState.live2dModel = model;
        stageState.live2dReady = true;
        els.canvas.hidden = false;
        if (els.viewToggle) {
          els.viewToggle.hidden = false;
          els.viewToggle.textContent = stageState.viewMode === "half" ? "切換全身" : "切換半身";
        }
        els.fallbackStage.classList.add("hidden");
        els.modePill.textContent = "Live2D：" + (modelInfo.name || "大肥魚");
      } catch (err) {
        console.warn("[activity] Live2D 初始化降級為 2D 語音舞台：", err);
        els.modePill.textContent = "語音舞台（Live2D 降級）";
        els.fallbackHint.textContent = "Live2D 未就緒，已自動切換為動態語音舞台";
      }
    }

    function animationLoop(nowMs) {
      if (stageState.player) return;
      const targetMouth = sampleMouthOpen(nowMs);
      stageState.smoothedMouth += (targetMouth - stageState.smoothedMouth) * 0.42;
      if (stageState.smoothedMouth < 0.005) stageState.smoothedMouth = 0;

      if (!stageState.live2dReady) {
        const tSec = nowMs / 1000;
        const floatY = Math.sin(tSec * 2.1) * 6;
        const mouthScaleY = 1 + stageState.smoothedMouth * 2.4;
        const ringScale = 1 + stageState.smoothedMouth * 0.22;
        const blink = computeBlinkValue(nowMs);
        els.avatarOrb.style.transform = "translateY(" + floatY.toFixed(1) + "px)";
        els.avatarMouth.style.transform = "scaleY(" + mouthScaleY.toFixed(2) + ")";
        els.avatarRing.style.transform = "scale(" + ringScale.toFixed(3) + ")";
        els.avatarRing.style.opacity = String(0.28 + stageState.smoothedMouth * 0.65);
        els.eyeL.style.transform = "scaleY(" + blink.toFixed(2) + ")";
        els.eyeR.style.transform = "scaleY(" + blink.toFixed(2) + ")";
      }
      requestAnimationFrame(animationLoop);
    }

    ${playerScript}

    function handleServerMessage(msg) {
      if (stageState.player) return stageState.player.receive(msg);
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "snapshot" || msg.type === "stage_update" || msg.type === "live2d_update") {
        const room = msg.room;
        if (!room) return;
        stageState.room = room;
        stageState.activeGesture = room.activeGesture
          ? { name: room.activeGesture.name, side: room.activeGesture.side, startedAt: performance.now() }
          : null;
        if (room.lipSync && Array.isArray(room.lipSync.values)) {
          stageState.lipSync = room.lipSync;
          stageState.lipSyncLocalStart = performance.now();
        } else if (msg.type === "snapshot") {
          stageState.lipSync = null;
        }
        renderRoomSubtitle(room);
        void loadExpressionFiles(room.activeExpressionFiles || []);
        return;
      }
      if (msg.type === "lipsync_start" && msg.lipSync) {
        stageState.lipSync = msg.lipSync;
        stageState.lipSyncLocalStart = performance.now();
        return;
      }
      if (msg.type === "lipsync_stop") {
        stageState.lipSync = null;
      }
    }

    function connectWebSocket(wsToken) {
      clearTimeout(stageState.reconnectTimer);
      if (stageState.ws) {
        try { stageState.ws.close(); } catch {}
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = proto + "//" + window.location.host + apiUrl("/ws?token=" + encodeURIComponent(wsToken));
      const ws = new WebSocket(wsUrl);
      stageState.ws = ws;
      let stable = false;

      ws.addEventListener("open", () => {
        if (stageState.ws !== ws) return;
        // 連線需穩定一段時間才歸零失敗計數，避免「連上即斷」形成無限快速循環。
        clearTimeout(stageState.stableTimer);
        stageState.stableTimer = setTimeout(() => {
          if (stageState.ws !== ws) return;
          stable = true;
          stageState.wsFailures = 0;
          stageState.authFailures = 0;
        }, WS_STABLE_MS);
        hideError();
        setConnStatus("已連線語音房", "live");
      });
      ws.addEventListener("message", (ev) => {
        if (stageState.ws !== ws) return;
        try {
          handleServerMessage(JSON.parse(String(ev.data)));
        } catch {}
      });
      ws.addEventListener("close", (ev) => {
        if (stageState.ws !== ws) return;
        stageState.ws = null;
        stageState.lipSync = null;
        clearTimeout(stageState.reconnectTimer);
        clearTimeout(stageState.stableTimer);
        if (stageState.reconnectStopped) return;
        stageState.player?.disconnect();
        const code = ev && typeof ev.code === "number" ? ev.code : 0;
        if (code === WS_CLOSE_LEFT_VOICE) {
          // 已離開語音頻道：重新授權也會被拒，停止自動重連。
          stageState.reconnectStopped = true;
          setConnStatus("已離開語音頻道", "err");
          if (stageState.player) {
            stageState.player.receive({ type: "player_end" });
            return;
          }
          showError("已離開語音頻道", "舞台連線已停止。請重新加入語音頻道後，關閉並重新開啟活動。");
          return;
        }
        if (code === WS_CLOSE_SESSION_EXPIRED) {
          // 舞台憑證到期：稍候（最小延遲）即重新授權取得新憑證。
          setConnStatus("正在更新舞台憑證…", "warn");
          stageState.reconnectTimer = setTimeout(() => bootstrap(true), WS_EXPIRED_RETRY_MS);
          return;
        }
        // 後端重啟會更換簽章密鑰；HTTP upgrade 401／403 在瀏覽器只呈現 1006。
        // 無法依 close code 判斷憑證失效，必須重新授權取得新憑證。
        if (stable) {
          setConnStatus("重連中…", "warn");
          stageState.reconnectTimer = setTimeout(() => bootstrap(true), WS_RETRY_BASE_MS);
          return;
        }
        // 從未 open 或 open 後未穩定即關閉：授權成功不代表連線可用，改以指數退避並設上限。
        stageState.wsFailures = (stageState.wsFailures || 0) + 1;
        if (stageState.wsFailures >= WS_MAX_OPEN_FAILURES) {
          stageState.reconnectStopped = true;
          setConnStatus("連線失敗", "err");
          showError("舞台連線失敗，請關閉活動後重新開啟", "已連續 " + stageState.wsFailures + " 次無法建立舞台連線，已停止自動重試。");
          return;
        }
        const delay = retryDelayMs(stageState.wsFailures);
        setConnStatus("重連中…（" + Math.round(delay / 1000) + " 秒後重試）", "warn");
        stageState.reconnectTimer = setTimeout(() => bootstrap(true), delay);
      });
      ws.addEventListener("error", () => {
        if (stageState.ws !== ws) return;
        setConnStatus("連線異常", "err");
      });
    }

    // 宣告於 connectWebSocket 之後：僅在事件回呼時使用。
    const WS_CLOSE_SESSION_EXPIRED = 4001;
    const WS_CLOSE_LEFT_VOICE = 4003;
    const WS_RETRY_BASE_MS = 2500;
    const WS_RETRY_MAX_MS = 60000;
    const WS_MAX_OPEN_FAILURES = 8;
    const AUTH_MAX_FAILURES = 8;
    const WS_STABLE_MS = 10000;
    const WS_EXPIRED_RETRY_MS = 1000;

    /** 第 n 次連續失敗後的重試延遲：2.5 秒起倍增，上限 60 秒。 */
    function retryDelayMs(failures) {
      return Math.min(WS_RETRY_MAX_MS, WS_RETRY_BASE_MS * Math.pow(2, Math.max(0, failures - 1)));
    }

    let discordSdk = null;
    let authenticating = false;
    let oauthAccessToken = ""; // 僅存頁面記憶體，不寫入網址或本機儲存。
    let authorizationBlocked = false;
    async function bootstrap(reconnecting = false) {
      if (authenticating || stageState.reconnectStopped) return;
      authenticating = true;
      clearTimeout(stageState.reconnectTimer);
      const urlParams = new URLSearchParams(window.location.search);
      const isDiscordFrame = Boolean(urlParams.get("frame_id"));

      try {
        let authResJson;
        if (!isDiscordFrame && BOOT.allowDevPreview) {
          setConnStatus("本機預覽驗證中…", "warn");
          const previewGuild = urlParams.get("guild") || "dev-preview";
          const res = await fetch(apiUrl("/api/activity/dev-auth"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ guildId: previewGuild }),
          });
          if (!res.ok) throw new Error("本機預覽驗證失敗（HTTP " + res.status + "）");
          authResJson = await res.json();
        } else {
          if (!BOOT.clientId) {
            throw new Error("後端尚未設定 DISCORD_CLIENT_ID。");
          }
          setConnStatus("等待 Discord 握手…", "warn");
          const sdk = discordSdk || await createDiscordSdk(BOOT.clientId);
          discordSdk = sdk;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(
              "Discord 握手逾時（15 秒）。請關閉活動後重新啟動；若仍失敗，請確認 Activities URL Mapping 與 Tunnel 指向目前後端，並檢查 Discord 開發者工具的 Console。",
            )), 15000);
            Promise.resolve(sdk.ready()).then(resolve, reject).finally(() => clearTimeout(timer));
          });

          if (authorizationBlocked) throw new Error("Discord 授權未完成，請關閉並重新開啟活動。");
          setConnStatus(oauthAccessToken ? "正在更新舞台憑證…" : "正在向 Discord 授權…", "warn");
          let authPrompt = null;
          if (!oauthAccessToken) {
            try {
              authPrompt = await sdk.commands.authorize({
            client_id: BOOT.clientId,
            response_type: "code",
            state: "",
            prompt: "none",
            scope: ["identify"],
          });
            } catch (error) {
              authorizationBlocked = true;
              throw new Error("Discord 授權未回應，請關閉並重新開啟活動。" + (error instanceof Error ? error.message : ""));
            }
          }

          const res = await fetch(apiUrl("/api/activity/auth"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              ...(oauthAccessToken ? { accessToken: oauthAccessToken } : { code: authPrompt.code }),
              instanceId: sdk.instanceId || urlParams.get("instance_id") || "",
              playerOnly: !!stageState.player,
              playerSongId: stageState.playerSongId,
              guildId: sdk.guildId || urlParams.get("guild_id") || "",
              channelId: sdk.channelId || urlParams.get("channel_id") || "",
            }),
          });
          authResJson = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (res.status === 401) authorizationBlocked = true;
            const authError = new Error(authResJson.error || "認證失敗（HTTP " + res.status + "）");
            // 403：無權觀看此語音房（例如已離開語音頻道），重試無意義，比照 4003 停止。
            if (res.status === 403) authError.stopReconnect = true;
            throw authError;
          }
          if (!oauthAccessToken) {
            oauthAccessToken = authResJson.access_token;
            await sdk.commands.authenticate({ access_token: oauthAccessToken });
          }
        }

        if (authResJson.playerOnly && !stageState.player) {
          stageState.playerSongId = authResJson.playerSongId;
          stageState.player = songPlayer();
        }
        stageState.wsToken = authResJson.wsToken;
        // 不在此歸零失敗計數：授權成功不代表 WebSocket 可連上，僅在連線穩定後歸零。
        connectWebSocket(authResJson.wsToken);
        // WebSocket 已建立即解除鎖定：Live2D 初始化不可阻塞斷線後的重新授權。
        authenticating = false;
        if (!stageState.player && !stageState.live2dReady && !stageState.live2dInitializing) {
          stageState.live2dInitializing = true;
          Promise.resolve()
            .then(() => tryInitLive2d(authResJson.model))
            .catch(() => {})
            .finally(() => { stageState.live2dInitializing = false; });
        }
      } catch (err) {
        setConnStatus("驗證失敗", "err");
        const message = err instanceof Error ? err.message : String(err);
        if (stageState.player && err && err.stopReconnect) {
          stageState.player.receive({ type: "player_end" });
          return;
        }
        showError(stageState.player ? "無法連線到播放器" : "無法啟動大肥魚語音舞台", message);
        if (err && err.stopReconnect) {
          stageState.reconnectStopped = true;
          showError("無法觀看此語音房的舞台", message + "。請確認仍在語音頻道內，再關閉並重新開啟活動。");
        } else if (reconnecting && !authorizationBlocked) {
          stageState.authFailures = (stageState.authFailures || 0) + 1;
          if (stageState.authFailures >= AUTH_MAX_FAILURES) {
            stageState.reconnectStopped = true;
            showError("舞台連線失敗，請關閉活動後重新開啟", "已連續 " + stageState.authFailures + " 次無法取得舞台憑證，已停止自動重試。");
          } else {
            setConnStatus("等待後端恢復／重新驗證…", "warn");
            stageState.reconnectTimer = setTimeout(() => bootstrap(true), retryDelayMs(stageState.authFailures));
          }
        } else if (authorizationBlocked) {
          showError("請重新開啟活動", "Discord 授權逾時或已失效。請關閉並重新開啟活動，避免重複送出授權指令。");
        }
      } finally {
        // 成功路徑已提前解除；此處處理例外路徑。期間不會有其他 bootstrap 取得鎖。
        authenticating = false;
      }
    }

    requestAnimationFrame(animationLoop);
    void bootstrap();
  </script>
</body>
</html>`;
}
