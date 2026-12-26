// 播放列留在同一個舞台（深海歌劇院版型），字幕與角色依實際高度挪出空間。
// 點歌者與聽眾共用完全相同的三欄網格與高度，切換身分時零位移。
export const playerStyle = `
#song-player[hidden], #song-player [hidden], #song-player input[hidden] {display:none}
#song-player {
  --gold:#d9b675; --ivory:#f6f2e8; --dim:#ced9e899;
  --panel-bg:rgba(7,13,25,0.78); --panel-line:rgba(217,182,117,0.24);
  position:fixed; inset:auto 0 0; z-index:25;
  padding:0 36px max(26px, env(safe-area-inset-bottom));
  pointer-events:none;
}
#song-player .deck {
  pointer-events:auto; max-width:1280px; width:100%; min-width:0; margin:0 auto;
  display:grid; grid-template-columns:minmax(0,1fr) minmax(380px,1.8fr) 168px;
  column-gap:22px; align-items:center;
}
#song-player .sleeve-group {display:flex; align-items:center; gap:30px; min-width:0}
#song-player .sleeve {position:relative; width:56px; height:56px; flex:none}
#song-player .sleeve.wide {width:84px; height:48px}
#song-player .sleeve-disc {
  position:absolute; left:22px; top:3px; width:50px; height:50px; border-radius:50%;
  background:radial-gradient(circle at 50% 50%, #d9b675 0 11%, #1a2232 11.5% 13.5%, #070a10 14% 100%);
  box-shadow:inset 0 0 0 1px #ffffff14, 0 4px 12px #000000a6;
  animation:song-spin 11s linear infinite;
}
#song-player .sleeve.wide .sleeve-disc {left:54px; top:2px; width:44px; height:44px}
#song-player .sleeve-disc::before {
  content:""; position:absolute; inset:0; border-radius:50%;
  background:
    repeating-radial-gradient(circle at 50% 50%, #ffffff0a 0 1px, transparent 1px 3px),
    conic-gradient(from 25deg, transparent 0 38deg, #ffffff28 56deg, transparent 74deg 215deg, #ffffff1c 236deg, transparent 254deg);
}
#song-player .sleeve-disc::after {
  content:""; position:absolute; left:50%; top:50%; width:5px; height:5px;
  transform:translate(-50%,-50%); border-radius:50%; background:#070b12;
}
#song-player .deck.paused .sleeve-disc,
#song-player .deck.paused .d-eq i {animation-play-state:paused}
@keyframes song-spin {from{transform:rotate(0deg)} to{transform:rotate(360deg)}}
@keyframes song-eq {0%,100%{transform:scaleY(0.28)} 50%{transform:scaleY(1)}}
#song-player .cover {
  position:relative; z-index:2; width:56px; height:56px; overflow:hidden;
  border:1px solid rgba(217,182,117,0.44); background:#0c1c34;
  box-shadow:0 8px 20px #00000090;
}
#song-player .cover.wide {width:84px; height:48px}
#song-player .cover svg, #song-player .cover img {display:block; width:100%; height:100%; object-fit:cover}
#song-player .cover img {position:absolute; inset:0}
#song-player .s-meta {min-width:0; display:flex; flex-direction:column; gap:3px}
#song-player .s-eyebrow {
  font-size:11px; letter-spacing:0.06em; color:var(--gold);
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  user-select:text; -webkit-user-select:text; cursor:text;
}
#song-player #song-title {
  font-family:"Noto Serif TC","Songti TC","PMingLiU",Georgia,serif;
  font-size:17px; font-weight:600; color:var(--ivory); letter-spacing:0.03em;
  line-height:1.25; margin-block:0.11em; white-space:normal; overflow-wrap:anywhere; overflow:hidden;
  display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2;
  user-select:text; -webkit-user-select:text; cursor:text;
}
#song-player .deck-center {
  display:flex; flex-direction:column; align-items:center; justify-content:flex-end; gap:6px;
  width:100%; min-width:0; height:78px; padding:8px 18px 10px;
  background:var(--panel-bg); border:1px solid var(--panel-line);
}
#song-player .transport {display:flex; align-items:center; justify-content:center; gap:6px; height:36px}
#song-player .d-listener-status {
  display:none; align-items:center; justify-content:center; gap:10px; height:36px;
  font-size:12px; letter-spacing:0.12em; color:rgba(246,242,232,0.8);
}
#song-player .d-eq {display:inline-flex; align-items:flex-end; gap:2.5px; height:11px}
#song-player .d-eq i {
  display:block; width:2px; height:100%; background:var(--gold); border-radius:1px;
  transform-origin:bottom; animation:song-eq 1.05s ease-in-out infinite;
}
#song-player .d-eq i:nth-child(2){animation-duration:.82s; animation-delay:-.2s}
#song-player .d-eq i:nth-child(3){animation-duration:1.18s; animation-delay:-.45s}
#song-player .d-eq i:nth-child(4){animation-duration:.9s; animation-delay:-.12s}
#song-player .deck.listener .transport {display:none}
#song-player .deck.listener .d-listener-status {display:flex}
#song-player button {
  display:grid; place-items:center; width:34px; height:34px; border:0; padding:0;
  cursor:pointer; background:transparent; color:rgba(246,242,232,0.82); border-radius:50%;
  transition:background 140ms, color 140ms, transform 100ms;
}
#song-player button:hover {background:rgba(217,182,117,0.12); color:var(--ivory)}
#song-player button:active {transform:scale(.94)}
#song-player button svg {width:20px; height:20px}
#song-player button[data-jump] svg {width:24px; height:24px}
#song-player #song-toggle {
  width:36px; height:36px; margin:0 4px; background:var(--gold); color:#091220;
}
#song-player #song-toggle:hover {background:#e8c98a; color:#091220}
#song-player #song-toggle svg {width:15px; height:15px}
#song-player .d-bar-row {
  width:100%; display:flex; align-items:center; gap:12px; height:16px;
}
#song-player .time {
  color:var(--dim); font:11px "Cascadia Mono","Consolas",ui-monospace,monospace;
  font-variant-numeric:tabular-nums; white-space:nowrap;
}
#song-player #song-time {color:var(--ivory); font-weight:500}
#song-player .bar-slot {position:relative; flex:1; display:flex; align-items:center; min-width:0; height:16px}
#song-player progress {
  display:block; width:100%; height:3px; margin:0; border:0; border-radius:2px;
  overflow:hidden; background:rgba(217,182,117,0.22); accent-color:var(--gold);
}
#song-player progress::-webkit-progress-bar {background:rgba(217,182,117,0.22)}
#song-player progress::-webkit-progress-value {background:var(--gold)}
#song-player progress::-moz-progress-bar {background:var(--gold)}
#song-player input[type="range"] {
  appearance:none; -webkit-appearance:none; width:100%; min-width:0; margin:0; background:none;
  display:block; height:24px; cursor:pointer; touch-action:none; --fill:0%; accent-color:var(--gold);
}
#song-player input[type="range"]::-webkit-slider-runnable-track {
  height:3px; border-radius:2px;
  background:linear-gradient(to right, var(--gold) var(--fill), rgba(217,182,117,0.22) var(--fill));
}
#song-player input[type="range"]::-webkit-slider-thumb {
  appearance:none; -webkit-appearance:none; width:9px; height:9px; border-radius:1px;
  background:var(--ivory); border:1.5px solid var(--gold);
  margin-top:-3px; transform:rotate(45deg);
}
#song-player input[type="range"]::-moz-range-track {height:3px; border-radius:2px; background:rgba(217,182,117,0.22)}
#song-player input[type="range"]::-moz-range-progress {height:3px; border-radius:2px; background:var(--gold)}
#song-player input[type="range"]::-moz-range-thumb {
  width:9px; height:9px; border-radius:1px; background:var(--ivory); border:1.5px solid var(--gold);
  transform:rotate(45deg);
}
#song-player .d-vol-box {
  display:flex; align-items:center; justify-content:center; min-width:0; height:78px; padding:0 14px;
  background:var(--panel-bg); border:1px solid var(--panel-line);
}
#song-player .volume-row {display:flex; align-items:center; gap:8px; width:100%; min-width:0; color:rgba(246,242,232,0.75)}
#song-player .volume-row input[type="range"] {flex:1; width:auto; min-width:0}
#song-player .volume-row svg {width:15px; height:15px; flex:none}
#song-player .volume-row output {
  min-width:3.5ch; text-align:right; color:rgba(206,217,232,0.68);
  font:10.5px "Cascadia Mono","Consolas",ui-monospace,monospace; font-variant-numeric:tabular-nums;
}
#song-player .d-listener-tag {
  display:none; flex-direction:column; align-items:center; justify-content:center; gap:3px;
  text-align:center; font-size:11px; letter-spacing:0.12em; color:rgba(217,182,117,0.88);
  min-width:0;
}
#song-player .d-listener-tag span {
  font-size:10px; letter-spacing:0.04em; color:rgba(206,217,232,0.62);
  max-width:140px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
#song-player .deck.listener .volume-row {display:none}
#song-player .deck.listener .d-listener-tag {display:flex}
#song-player .feedback {
  pointer-events:auto; max-width:1280px; margin:5px auto 0; min-height:0;
  color:#fed48c; font-size:12px; text-align:center;
}
#song-player .feedback:empty {display:none}
#song-player :focus-visible {outline:1.5px solid var(--gold); outline-offset:2px}
body.with-song .subtitle-card.song-only {display:none}
body.with-song .subtitle-dock {bottom:calc(var(--song-space) + 12px); left:44px; right:44px}
body.with-song .subtitle-card {padding:10px 16px; max-height:calc((100vh - var(--song-space)) * .44); overflow-y:auto; pointer-events:auto}
body.with-song .subtitle-card:not(.visible) {pointer-events:none}
body.with-song .reply-line {font-size:clamp(16px,2.2vw,24px)}
body.with-song .has-lyrics .subtitle-card {max-height:calc((100vh - var(--song-space)) * .28)}
body.with-song .fallback-stage {bottom:var(--song-space); padding-bottom:min(14vh,100px)}
body.with-song .avatar-orb {width:min(36vw, 30vh, 202px); height:min(36vw, 30vh, 202px); flex:none}
@media (prefers-reduced-motion:reduce) {
  #song-player .sleeve-disc, #song-player .d-eq i {animation:none}
}
@media (max-width:860px) {
  #song-player {padding:0 12px max(12px, env(safe-area-inset-bottom))}
  #song-player .deck {
    grid-template-columns:minmax(0,1fr) 156px;
    row-gap:8px; column-gap:10px;
  }
  #song-player .sleeve-group {grid-row:1; grid-column:1; gap:14px}
  #song-player .sleeve {width:44px; height:44px}
  #song-player .sleeve.wide {width:68px; height:38px}
  #song-player .sleeve-disc {display:none}
  #song-player .cover {width:44px; height:44px}
  #song-player .cover.wide {width:68px; height:38px}
  #song-player #song-title {font-size:15px}
  #song-player .d-vol-box {grid-row:1; grid-column:2; width:156px; height:48px; padding:0 10px}
  #song-player .deck-center {grid-row:2; grid-column:1 / -1; height:72px; padding:6px 12px 9px}
  #song-player .d-listener-tag span {max-width:132px}
  body.with-song .subtitle-dock {left:16px; right:16px}
}
@media (max-width:480px) {
  #song-player {padding:0 10px max(10px, env(safe-area-inset-bottom))}
  #song-player .deck {grid-template-columns:minmax(0,1fr) 118px; column-gap:8px; row-gap:7px}
  #song-player .sleeve-group {gap:10px}
  #song-player .d-vol-box {width:118px; padding:0 8px}
  #song-player .deck-center {padding:6px 10px 8px}
  #song-player .volume-row {gap:5px}
  #song-player .volume-row output {min-width:0; font-size:10px}
  #song-player .d-listener-tag span {max-width:100px}
}
@media (max-height:460px) {
  #song-player {padding-bottom:max(6px, env(safe-area-inset-bottom))}
  #song-player .deck-center, #song-player .d-vol-box {height:56px}
  #song-player #song-title {font-size:14px}
  body.with-song .topbar {top:6px; left:10px; right:10px}
  body.with-song .subtitle-card {padding:6px 12px}
  body.with-song .fallback-hint {display:none}
}
`;

const jump = (forward: boolean) => `
  <button type="button" data-jump="${forward ? "forward" : "back"}" title="${forward ? "快轉" : "倒退"} 10 秒" aria-label="${forward ? "快轉" : "倒退"} 10 秒">
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <path d="M8 8a12 12 0 1 1-4 9 M8 2v7h7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
        transform="${forward ? "translate(32 0) scale(-1 1)" : ""}"/>
      <text x="16" y="21" fill="currentColor" font-size="11" text-anchor="middle" font-weight="bold">10</text>
    </svg>
  </button>`;

export const playerMarkup = `
<section id="song-player" hidden aria-label="舞台播放器"></section>
<template id="song-template">
  <div class="deck">
    <div class="sleeve-group">
      <div class="sleeve" aria-hidden="true">
        <div class="sleeve-disc"></div>
        <div class="cover" id="song-cover">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <defs>
              <linearGradient id="cv-bg" x1="0" y1="0" x2="0.6" y2="1"><stop offset="0%" stop-color="#1e3c68"/><stop offset="52%" stop-color="#0e2240"/><stop offset="100%" stop-color="#071122"/></linearGradient>
              <radialGradient id="cv-glow" cx="0.68" cy="0.3" r="0.46"><stop offset="0%" stop-color="#fff0cd" stop-opacity="0.95"/><stop offset="32%" stop-color="#d9b675" stop-opacity="0.38"/><stop offset="100%" stop-color="#0e2240" stop-opacity="0"/></radialGradient>
            </defs>
            <rect width="120" height="120" fill="url(#cv-bg)"/>
            <circle cx="82" cy="36" r="42" fill="url(#cv-glow)"/>
            <circle cx="83" cy="34" r="10.5" fill="#faf0d8"/>
            <path d="M0 78 Q34 62 66 77 T120 71 L120 120 L0 120 Z" fill="#0d2546"/>
            <path d="M0 91 Q42 78 78 93 T120 88 L120 120 L0 120 Z" fill="#071428"/>
            <path d="M12 96 Q54 84 108 98" fill="none" stroke="#d9b675" stroke-opacity="0.52" stroke-width="1"/>
          </svg>
        </div>
      </div>
      <div class="s-meta">
        <div class="s-eyebrow" id="song-state"></div>
        <div id="song-title"></div>
      </div>
    </div>
    <div class="deck-center">
      <div class="transport" id="song-controls">
        <button type="button" data-action="restart" title="從頭播放" aria-label="從頭播放">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="2.2" height="14" rx=".4"/><path d="M18.5 5.5L9.5 12L18.5 18.5Z"/></svg>
        </button>
        ${jump(false)}
        <button type="button" id="song-toggle" title="暫停" aria-label="暫停">
          <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path id="song-symbol" d="M4.5 3.5h3.8v13H4.5zM11.7 3.5h3.8v13h-3.8z"/></svg>
        </button>
        ${jump(true)}
        <button type="button" data-action="skip" title="跳過這首" aria-label="跳過這首">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5.5 5.5L14.5 12L5.5 18.5Z"/><rect x="16.8" y="5" width="2.2" height="14" rx=".4"/></svg>
        </button>
      </div>
      <div class="d-listener-status" aria-live="polite">
        <span class="d-eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
        <span id="song-listener-text">正在聆聽 · 同步播放中</span>
      </div>
      <div class="d-bar-row">
        <span class="time" id="song-time">00:00</span>
        <div class="bar-slot">
          <progress id="song-progress" aria-label="播放進度"></progress>
          <input id="song-seek" type="range" min="0" max="1" value="0" step="0.1" aria-label="播放位置" />
        </div>
        <span class="time" id="song-length">00:00</span>
      </div>
    </div>
    <div class="d-vol-box">
      <div class="volume-row" id="song-volume-row">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 0 1 0 7"/></svg>
        <input id="song-volume" type="range" min="0" max="100" step="1" value="100" aria-label="全頻道歌曲音量" title="調整所有聽眾的歌曲音量" />
        <output id="song-percent" for="song-volume">100%</output>
      </div>
      <div class="d-listener-tag">
        <strong>聽眾模式</strong>
        <span id="song-listener-owner">由點歌者控制</span>
      </div>
    </div>
  </div>
  <p class="feedback" id="song-feedback" role="status"></p>
</template>
`;

export const playerScript = `
    function createStagePlayer() {
      const dock = document.getElementById("song-player");
      const template = document.getElementById("song-template");
      const watermark = document.getElementById("stage-watermark");
      const backdrop = document.getElementById("stage-backdrop");
      const backdropImg = document.getElementById("stage-backdrop-img");
      const clock = t => [Math.floor(t / 60), Math.floor(t % 60)].map(n => String(n).padStart(2, "0")).join(":");
      let current = null;
      function fitWatermark() {
        if (!watermark || !watermark.textContent) return;
        const vw = window.innerWidth || 1280;
        const maxPx = Math.min(250, Math.max(64, vw * 0.185));
        const minSinglePx = Math.max(40, vw * 0.052);
        watermark.classList.remove("multiline");
        watermark.style.fontSize = maxPx + "px";
        const avail = watermark.clientWidth || vw * 0.9;
        if (watermark.scrollWidth <= avail) return;
        const fitted = maxPx * (avail / watermark.scrollWidth) * 0.96;
        if (fitted >= minSinglePx) {
          watermark.style.fontSize = fitted.toFixed(1) + "px";
          return;
        }
        watermark.classList.add("multiline");
        let size = Math.min(maxPx * 0.65, Math.max(30, minSinglePx * 1.15));
        watermark.style.fontSize = size.toFixed(1) + "px";
        const maxHeight = Math.min(window.innerHeight * 0.34, size * 2.55);
        for (let i = 0; i < 10 && size > 24 && (watermark.scrollHeight > maxHeight || watermark.scrollWidth > avail); i++) {
          size *= 0.86;
          watermark.style.fontSize = size.toFixed(1) + "px";
        }
      }
      window.addEventListener("resize", fitWatermark);
      function clearBackdrop() {
        if (!backdrop) return;
        backdrop.classList.remove("active", "paused");
        if (backdropImg) backdropImg.removeAttribute("src");
      }
      function resize() {
        const height = dock.offsetHeight;
        if (height === stageState.songHeight) return;
        stageState.songHeight = height;
        document.body.style.setProperty("--song-space", height + "px");
        layoutLive2dModel(stageState.live2dApp, stageState.live2dModel);
      }
      new ResizeObserver(resize).observe(dock);

      function clear() {
        if (!current) return;
        clearInterval(current.timer);
        current = null;
        if (els.subtitleCard.classList.contains("song-only")) {
          els.subtitleCard.classList.remove("visible");
          if (stageState.fadeTimer) {
            clearTimeout(stageState.fadeTimer);
            stageState.fadeTimer = null;
          }
        }
        els.subtitleCard.classList.remove("song-only");
        dock.hidden = true;
        dock.replaceChildren();
        if (watermark) {
          watermark.textContent = "";
          watermark.classList.remove("multiline");
          watermark.style.fontSize = "";
        }
        clearBackdrop();
        microphone.hide();
        document.body.classList.remove("with-song");
        resize();
      }

      // 每首歌使用自己的 DOM 及歌曲 ID。上一首拖曳到一半時換歌，放開也不會改到新歌。
      function mount(songId, videoId) {
        clearBackdrop();
        dock.replaceChildren(template.content.cloneNode(true));
        const byId = name => document.getElementById("song-" + name);
        const deck = dock.querySelector(".deck");
        const controls = byId("controls"), seek = byId("seek"), volume = byId("volume");
        const progress = byId("progress"), toggle = byId("toggle"), feedback = byId("feedback");
        const volumeRow = byId("volume-row");
        const cover = byId("cover");
        cover.classList.toggle("wide", !!videoId);
        cover.closest(".sleeve")?.classList.toggle("wide", !!videoId);
        deck.classList.toggle("listener", !songId);
        const dragging = new Set();
        let state, sampledAt;
        if (songId) {
          progress.remove();
        } else {
          seek.remove();
          controls.remove();
          volumeRow.remove();
        }
        dock.hidden = false;
        document.body.classList.add("with-song");
        function send(action, value) {
          const ws = stageState.ws;
          if (!songId || current?.songId !== songId || !ws || ws.readyState !== 1) return;
          feedback.textContent = "";
          ws.send(JSON.stringify({ songId, action, value }));
        }
        function paint(input) {
          input.style.setProperty("--fill", (input.valueAsNumber / Number(input.max)) * 100 + "%");
          if (input === seek) {
            byId("time").textContent = clock(input.valueAsNumber);
            input.setAttribute("aria-valuetext", byId("time").textContent);
          } else {
            byId("percent").textContent = input.value + "%";
            input.setAttribute("aria-valuetext", input.value + "%");
          }
        }
        function bind(input, action) {
          input.addEventListener("pointerdown", () => dragging.add(input));
          input.addEventListener("input", () => paint(input));
          for (const event of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) {
            input.addEventListener(event, () => dragging.delete(input));
          }
          input.addEventListener("change", () => {
            dragging.delete(input);
            const value = input.valueAsNumber;
            if (!Number.isFinite(value)) return;
            if (input === seek) {
              state.position = value;
              sampledAt = performance.now();
            }
            send(action, value);
          });
        }
        if (songId) {
          bind(seek, "seek");
          bind(volume, "volume");
          toggle.onclick = () => send(state.paused ? "resume" : "pause");
          for (const button of controls.querySelectorAll("[data-jump]")) button.onclick = () => send(button.dataset.jump);
          for (const button of controls.querySelectorAll("[data-action]")) button.onclick = () => send(button.dataset.action);
        }
        function tick() {
          const elapsed = (performance.now() - sampledAt) / 1000;
          if (elapsed > 5) return clear();
          if (dragging.has(seek)) return;
          const position = Math.min(state.duration, state.position + (state.paused ? 0 : elapsed));
          if (songId) {
            seek.value = position;
            paint(seek);
          } else {
            progress.value = position;
            byId("time").textContent = clock(position);
          }
        }
        return {
          songId, videoId, timer: setInterval(tick, 100),
          error(text) { if (songId) feedback.textContent = text; },
          update(msg) {
            if (msg.cover && videoId) {
              const src = "data:image/jpeg;base64," + msg.cover;
              const image = new Image();
              image.alt = "";
              image.onload = () => cover.appendChild(image);
              image.src = src;
              if (backdrop && backdropImg) {
                backdropImg.onload = () => backdrop.classList.add("active");
                backdropImg.src = src;
              }
            }
            state = msg;
            sampledAt = performance.now();
            deck.classList.toggle("paused", msg.paused);
            if (backdrop) backdrop.classList.toggle("paused", !!msg.paused);
            const statusText = msg.paused ? "已暫停" : "播放中";
            const requester = typeof msg.requester === "string" && msg.requester.trim() ? msg.requester.trim() : "";
            byId("state").textContent = requester ? "點歌：" + requester + " · " + statusText : statusText;
            byId("listener-text").textContent = msg.paused ? "演唱已暫停" : "正在聆聽 · 同步播放中";
            byId("listener-owner").textContent = requester ? "由 " + requester + " 控制" : "由點歌者控制";
            byId("title").textContent = msg.title;
            byId("title").title = msg.title;
            if (watermark) {
              const rawTitle = String(msg.title || "").trim();
              const mainTitle = rawTitle.split(/\\s*[—–|｜（(\\[【]|\\s+-\\s+/)[0].trim() || rawTitle;
              if (watermark.textContent !== mainTitle) {
                watermark.textContent = mainTitle;
                fitWatermark();
              }
            }
            byId("length").textContent = clock(Math.round(msg.duration));
            if (songId) {
              seek.max = Math.max(0.1, (Math.ceil(msg.duration * 10) - 1) / 10);
              if (!dragging.has(volume)) {
                volume.value = msg.volume;
                paint(volume);
              }
              const label = msg.paused ? "繼續" : "暫停";
              toggle.setAttribute("aria-label", label);
              toggle.title = label;
              byId("symbol").setAttribute("d", msg.paused ? "M5.5 3.5L16.5 10L5.5 16.5Z" : "M4.5 3.5h3.8v13H4.5zM11.7 3.5h3.8v13h-3.8z");
            } else {
              progress.max = msg.duration;
            }
            tick();
          }
        };
      }

      // 隱藏只有同一個曲名的重複提示，對話與其他字幕照常顯示。
      function syncSubtitle() {
        const room = stageState.room;
        const title = document.getElementById("song-title")?.textContent;
        els.subtitleCard.classList.toggle("song-only", !!title && !room?.userText && room?.replyText === "♪ " + title);
      }
      return {
        clear, syncSubtitle,
        receive(msg) {
          if (msg.type === "player_end") return clear();
          if (msg.type === "player_error") return current?.error(msg.error);
          const songId = msg.canControl ? msg.songId : null;
          if (!current || current.songId !== songId || current.videoId !== msg.videoId) {
            clear();
            current = mount(songId, msg.videoId);
          }
          current.update(msg);
          syncSubtitle();
          resize();
          microphone.show(msg.paused);
        }
      };
    }
`;
