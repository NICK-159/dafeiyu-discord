import { previewScript, previewStyle } from "./model-preview.js";
import { avatarScript } from "./avatar-runtime.js";
import { microphoneMarkup, microphoneScript, microphoneStyle } from "./stage-microphone.js";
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
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  #stage-fx {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .cheer-heart {
    position: fixed;
    z-index: 15;
    width: 30px;
    height: 30px;
    margin: -15px 0 0 -15px;
    pointer-events: none;
    fill: #ff9ec4;
    stroke: #fff4f8;
    stroke-width: 1.2;
    filter: drop-shadow(0 2px 6px rgba(255, 90, 150, 0.55));
    animation: cheer-rise 1.6s ease-out forwards;
  }
  @keyframes cheer-rise {
    0% { opacity: 0; transform: translateY(6px) scale(0.5); }
    15% { opacity: 1; transform: translateY(-6px) scale(1.1); }
    100% { opacity: 0; transform: translateY(-110px) scale(0.9); }
  }
  @keyframes cheer-fade { 0%, 100% { opacity: 0; } 20%, 60% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) {
    .cheer-heart { animation-name: cheer-fade; }
  }
  #live2d-canvas {
    position: relative;
    width: 100%;
    height: 100%;
    display: block;
  }
  .fallback-stage {
    position: fixed;
    inset: 0;
    z-index: 3;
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
    font-size: 12px;
    letter-spacing: 0.14em;
    color: rgba(246, 242, 232, 0.78);
    background: rgba(7, 13, 25, 0.62);
    padding: 5px 14px;
    border-radius: 2px;
    border: 1px solid rgba(217, 182, 117, 0.26);
  }
  /* 舞台最底層：極淡柔焦微動封面氛圍（預留日後擴充影片底圖） */
  #stage-backdrop {
    position: fixed;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    pointer-events: none;
    opacity: 0;
    transition: opacity 1.1s ease;
  }
  #stage-backdrop.active { opacity: 1; }
  #stage-backdrop::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(to bottom, rgba(6, 15, 29, 0.54) 0%, rgba(6, 15, 29, 0.24) 48%, rgba(6, 15, 29, 0.66) 100%);
  }
  #stage-backdrop img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0.26;
    filter: blur(7px) saturate(0.88) brightness(0.8);
    transform: scale(1.06);
    animation: backdrop-drift 28s ease-in-out infinite alternate;
    will-change: transform;
  }
  #stage-backdrop.paused img { animation-play-state: paused; }
  @keyframes backdrop-drift {
    from { transform: scale(1.08) translate3d(0, 0, 0); }
    to { transform: scale(1.15) translate3d(0, -1.2%, 0); }
  }
  @media (prefers-reduced-motion: reduce) {
    #stage-backdrop { transition: none; }
    #stage-backdrop img { animation: none; }
  }
  /* 深海歌劇院：建築細線框、四角對位標記、巨型鏤空水印與直排題字（全皆不攔截點擊） */
  #stage-watermark {
    position: fixed;
    left: 5%;
    right: 5%;
    top: 9%;
    z-index: 1;
    text-align: center;
    font-family: "Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif;
    font-size: clamp(76px, 18.5vw, 250px);
    font-weight: 900;
    line-height: 1;
    letter-spacing: 0.14em;
    color: transparent;
    -webkit-text-stroke: 1.4px rgba(217, 182, 117, 0.34);
    filter: drop-shadow(0 2px 10px rgba(4, 10, 22, 0.72));
    -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 66%, transparent 100%);
    mask-image: linear-gradient(to bottom, #000 0%, #000 66%, transparent 100%);
    white-space: nowrap;
    overflow: hidden;
    pointer-events: none;
  }
  #stage-watermark.multiline {
    white-space: normal;
    word-break: break-word;
    text-wrap: balance;
    line-height: 1.08;
    letter-spacing: 0.06em;
    -webkit-text-stroke-width: 1.2px;
    -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 76%, transparent 100%);
    mask-image: linear-gradient(to bottom, #000 0%, #000 76%, transparent 100%);
  }
  #stage-watermark:empty { display: none; }
  .opera-frame {
    position: fixed;
    inset: 18px;
    border: 1px solid rgba(217, 182, 117, 0.14);
    pointer-events: none;
    z-index: 16;
    display: none;
  }
  .opera-corner {
    position: fixed;
    width: 12px;
    height: 12px;
    border: 0 solid rgba(217, 182, 117, 0.62);
    pointer-events: none;
    z-index: 16;
    display: none;
  }
  body.with-song .opera-frame,
  body.with-song .opera-corner { display: block; }
  .opera-corner.tl { top: 17px; left: 17px; border-top-width: 1.5px; border-left-width: 1.5px; }
  .opera-corner.tr { top: 17px; right: 17px; border-top-width: 1.5px; border-right-width: 1.5px; }
  .opera-corner.bl { bottom: 17px; left: 17px; border-bottom-width: 1.5px; border-left-width: 1.5px; }
  .opera-corner.br { bottom: 17px; right: 17px; border-bottom-width: 1.5px; border-right-width: 1.5px; }
  .opera-credit {
    position: fixed;
    right: 36px;
    top: 66px;
    z-index: 16;
    writing-mode: vertical-rl;
    font-family: "Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif;
    font-size: 12px;
    letter-spacing: 0.3em;
    color: rgba(246, 242, 232, 0.42);
    pointer-events: none;
    display: none;
    align-items: center;
    gap: 12px;
  }
  .opera-credit b { color: rgba(217, 182, 117, 0.78); font-weight: 500; }
  body.with-song .opera-credit { display: flex; }
  .topbar {
    position: fixed;
    top: 26px;
    left: 34px;
    right: 34px;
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
    gap: 10px;
  }
  .pill {
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.04em;
    padding: 3px 9px;
    border-radius: 3px;
    background: rgba(7, 13, 25, 0.56);
    border: 1px solid rgba(246, 242, 232, 0.14);
    color: rgba(226, 232, 240, 0.76);
  }
  .pill-btn {
    pointer-events: auto;
    cursor: pointer;
    font-family: inherit;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
  }
  .pill-btn:hover {
    background: rgba(217, 182, 117, 0.16);
    border-color: rgba(217, 182, 117, 0.55);
    color: #f6f2e8;
  }
  .pill.live { border-color: rgba(110, 231, 168, 0.45); color: #bbf7d0; }
  .pill.warn { border-color: rgba(251, 191, 36, 0.5); color: #fde68a; }
  .pill.err { border-color: rgba(248, 113, 113, 0.65); color: #fecaca; }
  .subtitle-dock {
    position: fixed;
    left: 44px;
    right: 44px;
    bottom: 24px;
    display: flex;
    justify-content: flex-start;
    pointer-events: none;
    z-index: 20;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }
  /* Spotify 式向上滾動明體歌詞軌，開放反白選取與複製 */
  .lyrics {
    position: relative;
    width: 100%;
    padding-left: 18px;
    border-left: 1px solid rgba(217, 182, 117, 0.44);
    user-select: text;
    -webkit-user-select: text;
  }
  .lyrics::before {
    content: "";
    position: absolute;
    left: -4px;
    top: 56px;
    width: 7px;
    height: 7px;
    background: #d9b675;
    transform: rotate(45deg);
    pointer-events: none;
    /* 疊在 .lyric-clip 的底色之上，菱形才不會被蓋掉半邊 */
    z-index: 1;
  }
  .lyrics[hidden] { display: none; }
  .lyric-clip {
    position: relative;
    height: 146px;
    overflow: hidden;
    /* 往右淡出的襯底，貼齊左側金線；上下柔邊由下方 mask 一併處理 */
    margin-left: -18px;
    padding-left: 18px;
    background: linear-gradient(90deg, rgba(7, 15, 29, 0.74) 0%, rgba(7, 15, 29, 0.56) 48%, rgba(7, 15, 29, 0.24) 80%, rgba(7, 15, 29, 0) 100%);
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 18%, #000 84%, transparent 100%);
    mask-image: linear-gradient(to bottom, transparent 0%, #000 18%, #000 84%, transparent 100%);
  }
  .lyric-track {
    display: flex;
    flex-direction: column;
    /* 讓各列的 offsetTop 以滾動軌為原點 */
    position: relative;
    transition: transform 520ms cubic-bezier(.22, .85, .32, 1);
    will-change: transform;
  }
  .lyric-row {
    flex: none;
    /* 面板拉滿寬，只讓文字本身接收指標，空白處的點擊要能落到舞台 */
    align-self: flex-start;
    max-width: 100%;
    pointer-events: auto;
    /* 每一句都換行完整顯示；單行時在最小列高內垂直置中 */
    display: flex;
    align-items: center;
    min-height: 34px;
    padding: 6px 0;
    line-height: 22px;
    font-family: "Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif;
    font-size: 15px;
    letter-spacing: 0.05em;
    color: rgba(226, 232, 240, 0.88);
    text-shadow: 0 2px 10px rgba(3, 8, 18, 0.94), 0 1px 2px rgba(0, 0, 0, 0.92);
    white-space: normal;
    overflow-wrap: anywhere;
    opacity: 0.34;
    cursor: text;
    user-select: text;
    -webkit-user-select: text;
    /* 字級不可做過渡：換句後要立刻量到最終的列高 */
    transition: opacity 380ms ease, color 380ms ease;
  }
  .lyric-row.is-past { opacity: 0.28; }
  .lyric-row.is-now {
    min-height: 44px;
    padding: 0;
    line-height: 1.3;
    font-size: clamp(18px, 2vw, 25px);
    font-weight: 600;
    color: #fffaf0;
    opacity: 1;
  }
  .lyric-row.is-next { opacity: 0.56; }
  .lyric-row.is-far { opacity: 0.28; }
  @media (prefers-reduced-motion: reduce) {
    .lyric-track, .lyric-row { transition: none; }
  }
  @media (max-width: 860px) {
    #stage-watermark { left: 4%; right: 4%; top: 8%; }
    .opera-frame, .opera-corner, .opera-credit,
    body.with-song .opera-frame, body.with-song .opera-corner, body.with-song .opera-credit { display: none; }
    .topbar { top: 12px; left: 12px; right: 12px; }
    .subtitle-dock { left: 14px; right: 14px; }
    .lyrics { padding-left: 14px; }
    .lyric-clip { height: 124px; margin-left: -14px; padding-left: 14px; }
    .lyric-row { min-height: 28px; padding: 5px 0; line-height: 18px; font-size: 13px; }
    .lyric-row.is-now { min-height: 38px; padding: 0; line-height: 1.3; font-size: clamp(16px, 4.2vw, 21px); }
    .lyrics::before { top: 44px; }
    .subtitle-card { padding: 10px 14px 12px 16px; }
  }
  /* 沒有對話時字幕卡不佔位，歌詞才能貼著底部 */
  .subtitle-dock.has-lyrics .subtitle-card:not(.visible) { display: none; }
  .subtitle-card {
    position: relative;
    width: 100%;
    padding: 12px 18px 14px 20px;
    border-radius: 2px;
    background: linear-gradient(90deg, rgba(7, 15, 29, 0.84) 0%, rgba(7, 15, 29, 0.6) 45%, rgba(7, 15, 29, 0.18) 78%, rgba(7, 15, 29, 0) 100%);
    border-left: 1.5px solid rgba(217, 182, 117, 0.56);
    opacity: 0;
    transform: translateY(8px);
    pointer-events: none;
    user-select: text;
    -webkit-user-select: text;
    transition: opacity 220ms ease, transform 220ms ease;
  }
  .subtitle-card.visible {
    opacity: 1;
    transform: translateY(0);
    pointer-events: auto;
  }
  .sub-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 6px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.14em;
    color: rgba(217, 182, 117, 0.92);
  }
  .state-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.08em;
    padding: 2px 8px;
    border-radius: 2px;
    background: rgba(7, 13, 25, 0.68);
    border: 1px solid rgba(217, 182, 117, 0.34);
    color: rgba(246, 242, 232, 0.86);
  }
  .state-badge::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: #e8c98a;
    flex: none;
  }
  .state-badge[data-state="thinking"] { border-color: rgba(246, 196, 83, 0.42); color: #fde68a; }
  .state-badge[data-state="thinking"]::before { background: #f6c453; animation: badge-pulse 1.2s ease-in-out infinite; }
  .state-badge[data-state="listening"] { border-color: rgba(110, 231, 168, 0.42); color: #bbf7d0; }
  .state-badge[data-state="listening"]::before { background: #6ee7a8; }
  .state-badge[data-state="idle"] { border-color: rgba(246, 242, 232, 0.16); color: rgba(206, 217, 232, 0.68); }
  .state-badge[data-state="idle"]::before { background: #94a3b8; }
  @keyframes badge-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) {
    .state-badge[data-state="thinking"]::before { animation: none; }
  }
  .heard-line {
    font-size: 13.5px;
    color: rgba(206, 217, 232, 0.74);
    letter-spacing: 0.03em;
    margin-bottom: 7px;
    padding-left: 10px;
    border-left: 1px solid rgba(206, 217, 232, 0.24);
    line-height: 1.45;
    white-space: pre-line;
    cursor: text;
  }
  .reply-line {
    font-family: "Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif;
    font-size: clamp(19px, 2.3vw, 27px);
    font-weight: 600;
    letter-spacing: 0.04em;
    line-height: 1.48;
    color: #fffaf0;
    text-shadow: 0 2px 10px rgba(3, 8, 18, 0.92), 0 1px 2px rgba(0, 0, 0, 0.9);
    word-break: break-word;
    cursor: text;
  }
  .error-banner {
    position: fixed;
    inset: 0;
    display: none;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(5, 12, 24, 0.88);
    z-index: 40;
  }
  .error-banner.visible { display: flex; }
  .error-box {
    max-width: 520px;
    padding: 22px 26px;
    border-radius: 2px;
    background: rgba(7, 15, 29, 0.94);
    border: 1px solid rgba(248, 113, 113, 0.36);
    border-top: 2px solid rgba(248, 113, 113, 0.78);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
    line-height: 1.6;
  }
  .error-title {
    font-family: "Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: 0.04em;
    margin-bottom: 8px;
    color: #fecaca;
  }
  .error-detail { font-size: 13.5px; color: rgba(226, 232, 240, 0.86); }
${microphoneStyle}
${playerStyle}
  ${options.allowDevPreview ? previewStyle : ""}
</style>
</head>
<body>
  ${playerMarkup}
  ${microphoneMarkup}
  <div id="stage-backdrop" aria-hidden="true"><img id="stage-backdrop-img" alt="" /></div>
  <div id="stage-watermark" aria-hidden="true"></div>
  <div class="opera-frame" aria-hidden="true"></div>
  <i class="opera-corner tl" aria-hidden="true"></i>
  <i class="opera-corner tr" aria-hidden="true"></i>
  <i class="opera-corner bl" aria-hidden="true"></i>
  <i class="opera-corner br" aria-hidden="true"></i>
  <div class="opera-credit" aria-hidden="true"><b>大肥魚</b><span>深海歌劇院・實況翻唱</span></div>
  <div class="canvas-layer">
    <canvas id="stage-fx" aria-hidden="true"></canvas>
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

  <div id="subtitle-dock" class="subtitle-dock">
    <div id="lyrics" class="lyrics" hidden>
      <div class="lyric-clip">
        <div id="lyric-track" class="lyric-track"></div>
      </div>
    </div>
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
      subtitleDock: document.getElementById("subtitle-dock"),
      subtitleCard: document.getElementById("subtitle-card"),
      lyrics: document.getElementById("lyrics"),
      lyricTrack: document.getElementById("lyric-track"),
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
      phrases: null,
      phraseSource: null,
      plan: [],
      chorus: [],
      held: null,
      joy: { recent: [], until: -1e9 },
      sceneOff: false,
      mouthOpen: 0,
      smoothedMouth: 0,
      activeExpressionFiles: [],
      activeExpressionData: new Map(),
      motions: new Map(),
      singing: false,
      look: { zoom: 1, wash: 0, pulse: 0, spot: 0, rate: 0 },
      cheer: null,
      bowAt: 0,
      fxOff: false,
      vowelOff: false,
      lyricsOff: false,
      activeGesture: null,
      blinkState: { nextAt: performance.now() + 2800, startedAt: 0 },
      live2dModel: null,
      live2dApp: null,
      live2dReady: false,
      modelKey: undefined,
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

      const isIdleSongTitle = st === "idle" && !room.userText &&
        typeof room.replyText === "string" && room.replyText.startsWith("♪ ");
      const hasContent = Boolean(!isIdleSongTitle && (room.replyText || room.userText || st !== "idle"));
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
        gTag.className = "pill gesture";
        gTag.textContent = "動作：" + room.activeGesture.name;
        els.exprPills.appendChild(gTag);
      }
    }

    async function loadExpressionFiles(files) {
      stageState.activeExpressionFiles = Array.isArray(files) ? files : [];
      await loadExpressionData(stageState.activeExpressionFiles);
    }

    async function loadExpressionData(files) {
      for (const relFile of files) {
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

    ${avatarScript()}

    async function loadMotion(file) {
      if (!file || stageState.motions.has(file)) return;
      stageState.motions.set(file, null);
      try {
        const url = "/assets/model/" + file.split("/").map(encodeURIComponent).join("/");
        const res = await fetch(apiUrl(url + "?token=" + encodeURIComponent(stageState.wsToken)), { credentials: "include" });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (Array.isArray(data.Curves) && Number.isFinite(data.Meta?.Duration) && data.Meta.Duration > 0) {
          stageState.motions.set(file, data);
        }
      } catch { stageState.motions.delete(file); }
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
        refreshPhrases();
        return 0;
      }
      const v0 = ls.values[i0] || 0;
      const v1 = i0 + 1 < ls.values.length ? ls.values[i0 + 1] || 0 : 0;
      const frac = idx - i0;
      return v0 + (v1 - v0) * frac;
    }

    // 樂句只在嘴型來自純人聲時有意義。任何路徑換掉或清掉 lipSync 後都要重算。
    function refreshPhrases() {
      const ls = stageState.lipSync;
      if (stageState.phraseSource === ls) return;
      stageState.phraseSource = ls;
      stageState.phrases = ls && ls.vocal === true && Array.isArray(ls.values) ? buildPhrases(ls.values, ls.frameMs) : null;
      stageState.plan = stageState.phrases ? planScenes(ls, stageState.phrases) : [];
      stageState.chorus = stageState.phrases ? chorusSections(ls, stageState.phrases) : [];
    }

    const lyricMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let lyricSource = null;
    let lyricActiveIdx = null; // null 代表這首歌還沒排版過（-1 是尚未開唱）
    // 寬度改變會讓換行數改變：下一幀當成第一次排版重量，直接就位不滑動。只用系統字型，不必等字型載入。
    window.addEventListener("resize", () => { lyricActiveIdx = null; });

    // 每幀呼叫，只在內容或當前句改變時寫 DOM。歌詞是外部文字，只用 textContent。
    function renderLyrics(nowMs) {
      const lines = stageState.singing && !stageState.lyricsOff ? stageState.lipSync?.lyrics : null;
      const on = Boolean(lines?.length);
      if (els.lyrics.hidden === on) {
        els.lyrics.hidden = !on;
        els.subtitleDock.classList.toggle("has-lyrics", on);
      }
      if (!on) {
        if (lyricSource !== null) {
          lyricSource = null;
          lyricActiveIdx = null;
          els.lyricTrack.textContent = "";
        }
        return;
      }
      const reel = lyricReel(lines, nowMs - stageState.lipSyncLocalStart);
      if (!reel.texts.length) return;
      if (lyricSource !== lines) {
        lyricSource = lines;
        lyricActiveIdx = null;
        els.lyricTrack.textContent = "";
        for (const text of reel.texts) {
          const row = document.createElement("div");
          row.className = "lyric-row";
          row.textContent = text;
          els.lyricTrack.appendChild(row);
        }
      }
      const focusIdx = reel.singing ? reel.active : -1;
      if (focusIdx === lyricActiveIdx) return;
      const firstLayout = lyricActiveIdx === null;
      lyricActiveIdx = focusIdx;
      const children = els.lyricTrack.children;
      const narrow = window.innerWidth <= 860;
      const rowH = narrow ? 28 : 34;
      const scrollIdx = reel.singing ? reel.active : Math.max(0, reel.nextIdx);
      for (let i = 0; i < children.length; i++) {
        const d = reel.singing ? i - reel.active : i - scrollIdx + 1;
        children[i].className = "lyric-row " + (reel.singing && d === 0 ? "is-now" : d < 0 ? "is-past" : d === 1 ? "is-next" : "is-far");
      }
      // 各列高度隨換行數而定，class 全部更新完才能量聚焦列的位置
      const ty = lyricTrackOffset(rowH, children[scrollIdx].offsetTop);
      // 新歌第一次排版直接就位，不從上一首的位置滑過來
      els.lyricTrack.style.transition = firstLayout || lyricMotion?.matches ? "none" : "";
      els.lyricTrack.style.transform = "translateY(" + ty + "px)";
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

    ${microphoneScript}
    const microphone = createMicrophone();

    function layoutLive2dModel(app, model) {
      if (!app || !model) return;
      const w = window.innerWidth;
      const h = Math.max(1, window.innerHeight - (stageState.songHeight || 0));
      app.renderer.resize(w, window.innerHeight);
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
      baseModelScale *= stageState.camera?.scale ?? 1;
      baseModelY += (stageState.camera?.offsetY ?? 0) * h;
      model.anchor.set(0.5, 0.5);
      model.scale.set(baseModelScale);
      model.position.set(baseModelX, baseModelY);
      microphone.place();
    }

    if (els.viewToggle) {
      els.viewToggle.addEventListener("click", () => {
        stageState.viewMode = stageState.viewMode === "half" ? "full" : "half";
        els.viewToggle.textContent = stageState.viewMode === "half" ? "切換全身" : "切換半身";
        layoutLive2dModel(stageState.live2dApp, stageState.live2dModel);
      });
    }

    ${options.allowDevPreview ? previewScript : ""}

    function setupInteraction(info, bindings) {
      // 觀眾互動只影響自己的視窗，播放或對話進行中仍優先呈現房間行為。
      let cooldown = 0;
      els.canvas.addEventListener("pointerdown", (event) => {
        const now = performance.now();
        if (stageState.activeGesture || stageState.singing || stageState.lipSync ||
            now < cooldown || !info.greeting || (stageState.room?.state ?? "idle") !== "idle") return;
        cooldown = now + 3500;
        stageState.activeGesture = { ...info.greeting, local: true, startedAt: now, side: event.clientX < innerWidth / 2 ? -1 : 1 };
        void loadMotion(info.greeting.motion);
        if (info.greeting.expression) void loadExpressionFiles([info.greeting.expression]);
      });
      if (BOOT.allowDevPreview && info.preview) setupPreview(info, bindings);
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
        stageState.camera = modelInfo.rig?.camera;
        layoutLive2dModel(app, model);
        window.addEventListener("resize", () => layoutLive2dModel(app, model));

        // 掛載於 updateNaturalMovements（在 physics.evaluate 與 coreModel.update 之前執行，
        // 讓頭髮、尾巴、耳朵物理與每幀嘴型／表情／6 種肢體動作立即生效且不被 loadParameters 覆蓋）
        const coreModel = model.internalModel && model.internalModel.coreModel;
        if (coreModel && typeof coreModel.setParameterValueById === "function") {
          const table = coreModel._model?.parameters;
          if (!table || !modelInfo.rig) throw new Error("無法取得模型控制資訊");
          const ids = new Set(table.ids);
          const bindings = bindRig(modelInfo.rig, table);
          setupInteraction(modelInfo, bindings);
          const locked = new Set(modelInfo.rig.outputs);
          for (const b of bindings) if (b.axis === "mouthOpen") locked.add(b.id);
          // 嘴形軸平時讓表情照常改，只在唱母音時擋住，shapeHold 讓交接不跳動
          const shapeIds = new Set(bindings.filter(b => b.axis === "smile" || b.axis === "mouthSpread" || b.axis === "mouthFunnel")
            .map(b => b.id));
          let shapeHold = 0;
          const free = id => shapeIds.has(id) ? 1 - shapeHold : 1;
          const write = (id, v) => {
            if (ids.has(id) && Number.isFinite(v)) coreModel.setParameterValueById(id, v);
          };
          const weights = new Map();
          let lastFrame = performance.now();
          let lastPose;
          // 唱歌編排：校正檔沒填的槽位不做
          const scenes = modelInfo.singing || {};
          for (const slot of ["chorus", "interlude"]) {
            void loadMotion(scenes[slot]?.enter);
            void loadMotion(scenes[slot]?.exit);
          }
          void loadExpressionData(scenes.cheer || []);
          const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
          const applyMotion = (motion, at, weight) => {
            for (const curve of motion.Curves) {
              if (curve?.Target !== "Parameter" || !ids.has(curve.Id) || locked.has(curve.Id)) continue;
              const value = sampleCurve(curve.Segments, at);
              if (!Number.isFinite(value)) continue;
              const current = coreModel.getParameterValueById(curve.Id);
              write(curve.Id, current + weight * free(curve.Id) * (value - current));
            }
          };
          const holdScene = (now, event, gestureMotion) => {
            const clips = {};
            for (const slot of ["chorus", "interlude"]) {
              const enter = stageState.motions.get(scenes[slot]?.enter), exit = stageState.motions.get(scenes[slot]?.exit);
              if (enter && exit) clips[slot] = [enter.Meta.Duration * 1000, exit.Meta.Duration * 1000];
            }
            // bowAt 謝幕後不歸零，只在鞠躬那 1.8 秒讓開
            const bowingNow = stageState.bowAt && now - stageState.bowAt < 1800;
            const on = stageState.singing && !stageState.sceneOff && !reducedMotion?.matches && !event && !bowingNow;
            const want = on ? sceneAt(stageState.plan, now - stageState.lipSyncLocalStart) : null;
            // 手勢自帶動畫時立刻讓出手臂；只有姿態偏移的手勢則照常出場
            stageState.held = stepHeld(stageState.held, want, now, clips, Boolean(gestureMotion));
            if (!stageState.held) return;
            const sample = heldSample(stageState.held, now, clips);
            const files = scenes[stageState.held.slot];
            applyMotion(stageState.motions.get(sample.leaving ? files.exit : files.enter), sample.time, sample.weight);
          };
          model.internalModel.updateNaturalMovements = function patchedNaturalMovements() {
            const now = performance.now();
            const dt = Math.min(0.15, Math.max(0, (now - lastFrame) / 1000));
            lastFrame = now;
            const event = stageState.activeGesture;
            const elapsed = event ? (now - event.startedAt) / 1000 : 0;
            const action = event?.action;
            const offset = action?.gesture ? computeGesturePose(action.gesture, elapsed, event.side) : null;
            const motion = stageState.motions.get(event?.motion);
            refreshPhrases();
            // 平滑會讓動作晚約 50 ms，提前取樣讓下沉落在拍點上
            const cue = stageState.singing && stageState.phrases
              ? sampleCue(stageState.lipSync, stageState.phrases, now - stageState.lipSyncLocalStart + 50) : null;
            if (cue && stageState.vowelOff) cue.shape = null;
            shapeHold += ((cue?.shape && cue.inPhrase ? 1 : 0) - shapeHold) * (1 - Math.exp(-dt * 6));
            let pose = mixPose({
              time: now / 1000, state: stageState.room?.state ?? "idle", blink: computeBlinkValue(now),
              mouth: stageState.smoothedMouth, action, offset, elapsed, singing: stageState.singing, cue,
              side: event?.side ?? 1,
            });
            // 應援與謝幕疊在目標姿態上，一起經過平滑
            const cheer = stageState.cheer;
            if (cheer) pose = cheerPose(pose, cheer.x, cheer.y, cheer.side, (now - cheer.startedAt) / 1000);
            const bowing = stageState.bowAt ? (now - stageState.bowAt) / 1000 : 0;
            pose = bowPose(pose, bowing);
            if (lastPose) {
              // 一般姿態的係數會把每秒兩拍的律動抹平
              const alpha = 1 - Math.exp(-dt * (cue ? 18 : event ? 14 : 6));
              for (const key of Object.keys(pose)) {
                if (!key.startsWith("eyeOpen") && key !== "mouthOpen") {
                  pose[key] = lastPose[key] + alpha * (pose[key] - lastPose[key]);
                }
              }
            }
            lastPose = pose;
            if (stageState.calibrate) pose[stageState.calibrate.axis] = stageState.calibrate.value;
            applyPose(bindings, pose, write);
            holdScene(now, event, motion);
            // 原生動作只播一次。淡出後回到當前姿態，音訊和物理輸出保持獨立。
            if (motion && elapsed >= 0 && elapsed < motion.Meta.Duration) {
              const weight = Math.min(1, elapsed / 0.12, (motion.Meta.Duration - elapsed) / 0.18);
              applyMotion(motion, elapsed, weight);
            }
            if (event && !offset && elapsed > Math.max(action?.duration ?? 0, motion?.Meta.Duration ?? 0)) {
              if (stageState.activeGesture === event) {
                stageState.activeGesture = null;
                if (event.local && event.expression) void loadExpressionFiles(stageState.room?.activeExpressionFiles || []);
                els.exprPills.querySelector(".gesture")?.remove();
              }
            }
            // 房間指定的表情優先，眼睛款式疊在一起會破圖
            const joyful = stageState.singing && !stageState.sceneOff && now < stageState.joy.until &&
              !stageState.activeExpressionFiles.length;
            const shown = joyful ? scenes.cheer || [] : stageState.activeExpressionFiles;
            for (const file of shown) if (!weights.has(file)) weights.set(file, 0);
            for (const [file, prev] of weights) {
              const w = Math.max(0, Math.min(1, prev + (shown.includes(file) ? 1 : -1) * dt * 5));
              if (w === 0) { weights.delete(file); continue; }
              weights.set(file, w);
              for (const p of stageState.activeExpressionData.get(file) || []) {
                if (!p || !ids.has(p.Id) || locked.has(p.Id) || !Number.isFinite(p.Value)) continue;
                const cur = coreModel.getParameterValueById(p.Id);
                const value = p.Blend === "Multiply" ? cur * p.Value : p.Blend === "Overwrite" ? p.Value : cur + p.Value;
                write(p.Id, cur + w * free(p.Id) * (value - cur));
              }
            }
            const zoom = cameraZoom(), bow = bowWeight(bowing);
            const stageHeight = window.innerHeight - (stageState.songHeight || 0);
            // 以畫面上緣為縮放中心：頭頂原本在畫面內，推多近都不會頂出去
            model.scale.set(baseModelScale * zoom * (1 + bow * 0.02 + Math.max(0, -(offset?.posZ ?? 0)) * 0.019));
            model.position.set(baseModelX, baseModelY * zoom + bow * stageHeight * 0.025);
          };
        }

        stageState.live2dModel = model;
        stageState.live2dReady = true;
        stageState.mouthParts = modelInfo.mouthParts;
        microphone.place();
        els.canvas.hidden = false;
        if (els.viewToggle) {
          els.viewToggle.hidden = false;
          els.viewToggle.textContent = stageState.viewMode === "half" ? "切換全身" : "切換半身";
        }
        els.fallbackStage.classList.add("hidden");
        els.modePill.textContent = "Live2D：" + (modelInfo.name || "大肥魚");
      } catch (err) {
        console.warn("[activity] Live2D 初始化失敗，已降級為語音舞台");
        els.modePill.textContent = "語音舞台（Live2D 降級）";
        els.fallbackHint.textContent = "Live2D 未就緒，已自動切換為動態語音舞台";
      }
    }

    // 全身模式要看得到整個人，推拉幅度打六折
    function cameraZoom() {
      const zoom = stageState.look.zoom;
      return stageState.viewMode === "full" ? 1 + (zoom - 1) * 0.6 : zoom;
    }

    function animationLoop(nowMs) {
      const targetMouth = sampleMouthOpen(nowMs);
      stageState.smoothedMouth += (targetMouth - stageState.smoothedMouth) * 0.42;
      if (stageState.smoothedMouth < 0.005) stageState.smoothedMouth = 0;

      microphone.light(stageState.smoothedMouth);
      stageEffects.frame(nowMs);
      renderLyrics(nowMs);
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

    // 舞台效果畫在模型後方的 2D 畫布：不碰 Cubism 的算繪管線，沒有 Live2D 時也能用；
    // 光暈本來就是柔的，用六成解析度省填色。沒唱歌時不畫。
    function createStageEffects() {
      const canvas = document.getElementById("stage-fx");
      const ctx = canvas?.getContext("2d");
      const micLayer = document.getElementById("stage-mic");
      const reducedQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
      const HOME_TONE = [56, 189, 248];
      const RES = 0.6, CAP = 36, HEARTS = 12;
      let tone = HOME_TONE, goal = HOME_TONE, painted = "", beam, dot, note, song = "";
      let particles = [], carry = 0, last = 0, curtain = null, dirty = false, zoomed = false;
      const hearts = [], sent = [];

      const sprite = (w, h, paint) => {
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        paint(c.getContext("2d"));
        return c;
      };
      // 舞台中央的柔光固定用藍色：它鋪滿整個畫面，跟著封面換色就成了整個舞台染色
      const glow = ctx && sprite(128, 128, g => {
        const color = a => "rgba(60,190,250," + a + ")";
        const fill = g.createRadialGradient(64, 64, 0, 64, 64, 64);
        fill.addColorStop(0, color(1));
        fill.addColorStop(0.55, color(0.38));
        fill.addColorStop(1, color(0));
        g.fillStyle = fill;
        g.fillRect(0, 0, 128, 128);
      });

      // 顏色過渡中分級重畫，不必每幀重建漸層
      function paintLights() {
        const rgb = tone.map(v => Math.round(v / 10) * 10).join(",");
        if (rgb === painted) return;
        painted = rgb;
        const color = a => "rgba(" + rgb + "," + a + ")";
        // 光點偏白一些才看得出是亮的
        const pale = tone.map(v => Math.round(v + (255 - v) * 0.55)).join(",");
        dot = sprite(32, 32, g => {
          const fill = g.createRadialGradient(16, 16, 0, 16, 16, 16);
          fill.addColorStop(0, "rgba(255,255,255,0.95)");
          fill.addColorStop(0.35, "rgba(" + pale + ",0.6)");
          fill.addColorStop(1, "rgba(" + pale + ",0)");
          g.fillStyle = fill;
          g.fillRect(0, 0, 32, 32);
        });
        note = sprite(32, 32, g => {
          g.fillStyle = "rgb(" + pale + ")";
          g.font = "26px serif";
          g.textAlign = "center";
          g.textBaseline = "middle";
          g.fillText("♪", 16, 17);
        });
        beam = sprite(128, 256, g => {
          const fill = g.createLinearGradient(0, 0, 0, 256);
          fill.addColorStop(0, color(0.3));
          fill.addColorStop(1, color(0));
          g.fillStyle = fill;
          // 疊幾層由窄到寬的梯形做柔邊，免用濾鏡
          for (const spread of [20, 32, 44, 56, 64]) {
            g.beginPath();
            g.moveTo(60, 0);
            g.lineTo(68, 0);
            g.lineTo(64 + spread, 256);
            g.lineTo(64 - spread, 256);
            g.fill();
          }
        });
      }

      function setTone(msg) {
        const key = String(msg.videoId || "") + "|" + String(msg.title || "");
        if (key !== song) { song = key; goal = HOME_TONE; }
        if (typeof msg.cover !== "string" || !ctx) return;
        const image = new Image();
        image.onload = () => {
          if (key !== song) return;
          const small = sprite(16, 16, g => g.drawImage(image, 0, 0, 16, 16));
          goal = coverTone(small.getContext("2d").getImageData(0, 0, 16, 16).data) || HOME_TONE;
        };
        image.src = "data:image/jpeg;base64," + msg.cover;
      }

      function cheer(msg) {
        if (stageState.singing && !stageState.sceneOff) stageState.joy = joyCheer(stageState.joy, performance.now());
        if (stageState.fxOff || document.hidden || !Number.isFinite(msg.x) || !Number.isFinite(msg.y)) return;
        const x = Math.min(1, Math.max(0, msg.x)), y = Math.min(1, Math.max(0, msg.y));
        const ns = "http://www.w3.org/2000/svg";
        const heart = document.createElementNS(ns, "svg");
        heart.setAttribute("class", "cheer-heart");
        heart.setAttribute("viewBox", "0 0 24 24");
        heart.setAttribute("aria-hidden", "true");
        const path = document.createElementNS(ns, "path");
        path.setAttribute("d", "M12 21C5 15.5 2.5 12 2.5 8.5A5 5 0 0 1 12 6a5 5 0 0 1 9.5 2.5C21.5 12 19 15.5 12 21Z");
        heart.appendChild(path);
        heart.style.left = x * window.innerWidth + "px";
        heart.style.top = y * window.innerHeight + "px";
        const remove = () => {
          const i = hearts.indexOf(heart);
          if (i >= 0) hearts.splice(i, 1);
          heart.remove();
        };
        heart.addEventListener("animationend", remove);
        document.body.appendChild(heart);
        hearts.push(heart);
        while (hearts.length > HEARTS) hearts.shift().remove();
        const now = performance.now(), old = stageState.cheer;
        const active = old && now - old.startedAt < 800;
        // 仍在回應中就只換方向，停在保持段，避免重新起手造成抽動
        stageState.cheer = {
          x, y,
          side: active ? old.side : x < 0.5 ? -1 : 1,
          startedAt: active ? now - Math.min(240, now - old.startedAt) : now,
        };
      }

      // 只收舞台本身的點擊，播放器、按鈕、字幕與試配面板不算
      window.addEventListener("pointerdown", event => {
        const target = event.target;
        const onStage = target === els.canvas || target === document.body || target === document.documentElement ||
          target?.closest?.(".canvas-layer, .fallback-stage");
        if (!onStage || !stageState.singing || stageState.fxOff || !allowCheer(sent, performance.now())) return;
        const spot = {
          type: "cheer",
          x: Math.min(1, Math.max(0, event.clientX / window.innerWidth)),
          y: Math.min(1, Math.max(0, event.clientY / Math.max(1, window.innerHeight))),
        };
        const ws = stageState.ws;
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(spot));
        else if (stageState.localPreview) cheer(spot);
      });

      // 只有唱歌中的嘴型時間軸算一首歌，對話語音不會謝幕
      function watchCurtain(now) {
        const ls = stageState.lipSync;
        if (curtain) {
          const present = ls?.id === curtain.id;
          if (present) curtain.endAt = stageState.lipSyncLocalStart + ls.values.length * ls.frameMs;
          const due = curtainDue(curtain.endAt, present, stageState.singing, now);
          if (due === "bow" && !stageState.fxOff) stageState.bowAt = now;
          if (due !== "wait") curtain = null;
          if (due === "bow") return;
        }
        if (!curtain && stageState.singing && ls && ls.values?.length * ls.frameMs > 20000) {
          const endAt = stageState.lipSyncLocalStart + ls.values.length * ls.frameMs;
          if (now < endAt) curtain = { id: ls.id, endAt };
        }
      }

      function draw(now, dt, look, height) {
        const w = window.innerWidth, h = window.innerHeight;
        const cw = Math.round(w * RES), ch = Math.round(h * RES);
        if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
        ctx.setTransform(RES, 0, 0, RES, 0, 0);
        ctx.clearRect(0, 0, w, h);
        dirty = look.wash > 0 || particles.length > 0;
        if (!dirty) return;
        paintLights();
        const presence = Math.min(1, look.wash / 0.3);
        ctx.globalCompositeOperation = "lighter";
        ctx.globalAlpha = Math.min(1, look.wash * 0.2 + look.pulse * 0.08 + look.spot * 0.04);
        const size = Math.max(w, height) * 1.25;
        ctx.drawImage(glow, w / 2 - size / 2, height * 0.45 - size / 2, size, size);
        if (look.spot > 0) {
          // 加亮疊在深藍底上會讓紅變桃紫、黃變灰綠，光束改用一般混色才留得住色相
          ctx.globalCompositeOperation = "source-over";
          ctx.globalAlpha = look.spot * 0.62 + look.pulse * look.spot * 0.12;
          for (const side of [-1, 1]) {
            ctx.save();
            ctx.translate(w * (0.5 + side * 0.34), -height * 0.06);
            ctx.rotate(side * (0.3 + 0.13 * Math.sin(now / 1300 + side)));
            ctx.drawImage(beam, -height * 0.26, 0, height * 0.52, height * 1.1);
            ctx.restore();
          }
          ctx.globalCompositeOperation = "lighter";
        }
        const room = particleBudget(carry, look.rate, dt, particles.length, CAP);
        carry = room.carry;
        for (let i = 0; i < room.spawn; i++) {
          particles.push({
            x: Math.random() * w, y: height + 10, age: 0, life: 4 + Math.random() * 3,
            rise: height * (0.08 + Math.random() * 0.08), sway: 8 + Math.random() * 18, phase: Math.random() * 7,
            size: 7 + Math.random() * 9, note: Math.random() < 0.2,
          });
        }
        particles = particles.filter(p => {
          p.age += dt;
          p.y -= p.rise * dt;
          if (p.age >= p.life || p.y < -20 || presence <= 0) return false;
          ctx.globalAlpha = 0.7 * presence * Math.min(1, p.age * 2, (p.life - p.age) / 1.5);
          const px = p.x + Math.sin(p.age * 1.4 + p.phase) * p.sway;
          const d = p.note ? p.size * 1.8 : p.size;
          ctx.drawImage(p.note ? note : dot, px - d / 2, p.y - d / 2, d, d);
          return true;
        });
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      }

      function frame(now) {
        const dt = Math.min(0.1, Math.max(0, (now - (last || now)) / 1000));
        last = now;
        watchCurtain(now);
        refreshPhrases();
        const singing = stageState.singing && !stageState.fxOff;
        const cue = singing && stageState.phrases
          ? sampleCue(stageState.lipSync, stageState.phrases, now - stageState.lipSyncLocalStart) : null;
        const reduced = Boolean(reducedQuery?.matches);
        const age = cue ? chorusAge(stageState.chorus, now - stageState.lipSyncLocalStart) : null;
        const look = stageState.look = easeStage(stageState.look, stageTarget(cue, singing, reduced, age), dt, singing);
        if (reduced || document.hidden) particles = [];
        const height = window.innerHeight - (stageState.songHeight || 0);
        // 麥克風架跟著同一個中心縮放，推近時才不會和嘴巴錯開
        const zoom = cameraZoom();
        if (micLayer && (zoom !== 1 || zoomed)) {
          zoomed = zoom !== 1;
          micLayer.style.transformOrigin = "50% 0";
          micLayer.style.transform = zoomed ? "scale(" + zoom + ")" : "";
        }
        tone = tone.map((v, i) => v + (goal[i] - v) * Math.min(1, dt * 1.2));
        if (ctx && (look.wash > 0 || dirty || particles.length)) draw(now, dt, look, height);
      }
      return { frame, cheer, setTone };
    }

    ${playerScript}
    stageState.player = createStagePlayer();
    const stageEffects = createStageEffects();

    function handleServerMessage(msg) {
      if (msg?.type === "cheer") return stageEffects.cheer(msg);
      if (msg?.type === "player") {
        stageState.singing = !msg.paused;
        stageEffects.setTone(msg);
      }
      if (msg?.type === "player_end") stageState.singing = false;
      if (msg?.type === "player" || msg?.type === "player_end" || msg?.type === "player_error") {
        stageState.player.receive(msg);
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "snapshot" || msg.type === "stage_update" || msg.type === "live2d_update") {
        const room = msg.room;
        if (!room) return;
        stageState.room = room;
        syncTimeline(stageState, room.activeGesture, room.lipSync, msg.serverNow ?? room.updatedAt,
          performance.now(), msg.type === "snapshot");
        refreshPhrases();
        void loadMotion(stageState.activeGesture?.motion);
        renderRoomSubtitle({ ...room, activeGesture: stageState.activeGesture });
        stageState.player.syncSubtitle();
        void loadExpressionFiles(room.activeExpressionFiles || []);
        return;
      }
      if (msg.type === "lipsync_start" && msg.lipSync) {
        if (stageState.lipSync?.id !== msg.lipSync.id) {
          stageState.lipSync = msg.lipSync;
          const elapsed = Math.max(0, (msg.serverNow ?? msg.lipSync.startedAt) - msg.lipSync.startedAt);
          stageState.lipSyncLocalStart = performance.now() - elapsed;
          refreshPhrases();
        }
        return;
      }
      if (msg.type === "lipsync_stop") {
        stageState.smoothedMouth = 0;
        stageState.lipSync = null;
        refreshPhrases();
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
        setConnStatus(stageState.localPreview ? "本機預覽" : "已連線語音房", "live");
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
        stageState.player?.clear();
        stageState.singing = false;
        stageState.activeGesture = null;
        stageState.activeExpressionFiles = [];
        stageState.lipSync = null;
        stageState.phrases = stageState.phraseSource = null;
        clearTimeout(stageState.reconnectTimer);
        clearTimeout(stageState.stableTimer);
        const code = ev && typeof ev.code === "number" ? ev.code : 0;
        if (code === WS_CLOSE_LEFT_VOICE) {
          // 已離開語音頻道：重新授權也會被拒，停止自動重連。
          stageState.reconnectStopped = true;
          setConnStatus("已離開語音頻道", "err");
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
          stageState.localPreview = true;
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

        // 首次授權就記住模型版本，涵蓋尚在載入中的換模。相同版本續期時保留原有畫面。
        const model = authResJson.model;
        const modelKey = model?.enabled ? JSON.stringify([model.entryFile, model.revision]) : "";
        if (stageState.modelKey !== undefined && stageState.modelKey !== modelKey) {
          // 後端重啟可能同時更換校正及同名的素材，避免舊渲染器接收新舞台事件。
          stageState.reconnectStopped = true;
          setConnStatus("模型已更新，重新載入舞台…", "warn");
          window.location.reload();
          return;
        }
        stageState.modelKey = modelKey;
        stageState.wsToken = authResJson.wsToken;
        // 不在此歸零失敗計數：授權成功不代表 WebSocket 可連上，僅在連線穩定後歸零。
        connectWebSocket(authResJson.wsToken);
        // WebSocket 已建立即解除鎖定：Live2D 初始化不可阻塞斷線後的重新授權。
        authenticating = false;
        if (!stageState.live2dReady && !stageState.live2dInitializing) {
          stageState.live2dInitializing = true;
          Promise.resolve()
            .then(() => tryInitLive2d(authResJson.model))
            .catch(() => {})
            .finally(() => { stageState.live2dInitializing = false; });
        }
      } catch (err) {
        setConnStatus("驗證失敗", "err");
        const message = err instanceof Error ? err.message : String(err);
        showError("無法啟動大肥魚語音舞台", message);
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
