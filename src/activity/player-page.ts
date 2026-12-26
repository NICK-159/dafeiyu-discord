// 播放列留在同一個舞台，字幕與角色依實際高度挪出空間。
export const playerStyle = `
#song-player[hidden], #song-player [hidden] {display:none}
#song-player {
  --mint:#69f1d9; --dim:#bad3e9;
  position:fixed; inset:auto 0 0; z-index:25;
  padding:0 16px max(12px, env(safe-area-inset-bottom));
  pointer-events:none;
}
#song-player .deck {
  display:grid; grid-template-columns:auto minmax(0,1fr); column-gap:16px; align-items:center;
  grid-template-areas:"art title" "art tools" "feedback feedback";
  pointer-events:auto; max-width:960px; margin:auto; padding:12px 20px 9px;
  border:1px solid #6ed9f052; border-radius:18px;
  background:linear-gradient(110deg,#0d303ff5,#0a1932f5 60%);
  box-shadow:0 8px 24px #020a1970;
}
#song-player .cover {
  grid-area:art; height:64px; aspect-ratio:1; position:relative; overflow:hidden;
  border-radius:10px; background:#112940; box-shadow:0 0 0 1px #9be5ff2e;
}
#song-player .cover.wide {aspect-ratio:16/9; background:linear-gradient(160deg,#22b6bb,#16436b 70%)}
#song-player .cover svg,#song-player .cover img {display:block; width:100%; height:100%; object-fit:cover}
#song-player .cover img {position:absolute;inset:0}
#song-player .deck.listener .cover {height:44px}
#song-player .headline {grid-area:title; min-width:0}
#song-player .tools, #song-player progress {grid-area:tools; min-width:0}
#song-player .feedback {grid-area:feedback}
#song-player .headline, #song-player .transport, #song-player .volume-row {
  display:flex; align-items:center; gap:10px;
}
#song-player .state {display:flex; align-items:center; gap:6px; color:var(--mint); font-size:13px; white-space:nowrap}
#song-player .state svg {width:18px;height:18px}
#song-player #song-title {font-weight:600; flex:1; font-size:16px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis}
#song-player .time {color:var(--dim); font:13px ui-monospace,monospace;white-space:nowrap}
#song-player #song-time {color:var(--mint)}
#song-player .volume-row svg {width:19px; flex:none}
#song-player .volume-row output {min-width:4ch;text-align:right; font:13px ui-monospace,monospace}
#song-player .transport {gap:6px}
#song-player button {display:grid; place-items:center; width:40px; height:40px; border:0; cursor:pointer;
  background:transparent; color:#e2f1fa; border-radius:50%; padding:0}
#song-player button:hover {background:#ffffff1a}
#song-player button:active {transform:scale(.95)}
#song-player button svg {width:27px;height:27px}
#song-player #song-toggle {color:#082338;background:var(--mint)}
#song-player #song-toggle svg {width:24px;height:24px}
#song-player .feedback {color:#fed48c; font-size:13px; margin:4px 0 0}
#song-player .feedback:empty {display:none}
#song-player progress {display:block; width:100%; height:5px; margin:10px 0 3px; border:0;
  border-radius:8px; overflow:hidden; background:#34485f; accent-color:var(--mint)}
#song-player progress::-webkit-progress-bar {background:#34485f}
#song-player progress::-webkit-progress-value {background:var(--mint)}
#song-player progress::-moz-progress-bar {background:var(--mint)}
#song-player input {appearance:none;-webkit-appearance:none;width:100%;min-width:0; margin:0;background:none;
  display:block;height:38px;cursor:pointer;touch-action:none; --fill:0%; accent-color:var(--mint)}
#song-player input::-webkit-slider-runnable-track {
  height:6px;border-radius:10px;background:linear-gradient(to right,var(--mint) var(--fill),#34485f var(--fill))}
#song-player input::-webkit-slider-thumb {
  appearance:none;-webkit-appearance:none;width:18px;height:18px;border-radius:50%;background:#fff;
  margin-top:-6px;box-shadow:0 0 0 4px #63f1d426,0 2px 6px #0006}
#song-player input:active::-webkit-slider-thumb {box-shadow:0 0 0 8px #63f1d438}
#song-player input::-moz-range-track {height:6px;border-radius:8px;background:#34485f}
#song-player input::-moz-range-progress {height:6px;border-radius:8px;background:var(--mint)}
#song-player input::-moz-range-thumb {width:18px;height:18px;border:0;border-radius:50%;background:white}
#song-player :focus-visible {outline:2px solid var(--mint);outline-offset:3px;border-radius:8px}
#song-player .tools {display:grid; align-items:center; gap:18px; grid-template-columns:auto minmax(0,1fr) minmax(140px,24%); margin-top:6px}
#song-player .volume-row {width:100%}
body.with-song .subtitle-card.song-only {display:none}
body.with-song .subtitle-dock {bottom:calc(var(--song-space) + 8px);left:16px;right:16px}
body.with-song .subtitle-card {padding:10px 16px;max-height:calc((100vh - var(--song-space)) * .44);overflow-y:auto;pointer-events:auto}
body.with-song .subtitle-card:not(.visible) {pointer-events:none}
body.with-song .reply-line {font-size:clamp(16px,2.2vw,24px)}
/* 唱歌中有人對話時，字幕卡讓出高度給歌詞，兩者疊起來才不會蓋到臉 */
body.with-song .has-lyrics .subtitle-card {max-height:calc((100vh - var(--song-space)) * .28)}
body.with-song .fallback-stage {bottom:var(--song-space);padding-bottom:min(14vh,100px)}
body.with-song .avatar-orb {width:min(36vw, 30vh, 202px);height:min(36vw, 30vh, 202px); flex:none}
@media (max-width:600px) {
  #song-player {padding:0 8px max(8px, env(safe-area-inset-bottom))}
  #song-player .deck {padding:10px 12px 8px; column-gap:10px;
    grid-template-areas:"art title" "tools tools" "feedback feedback"}
  #song-player .cover, #song-player .deck.listener .cover {height:42px}
  #song-player .headline {display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 6px}
  #song-player .time {grid-column:2}
  #song-player .state span {position:absolute;clip-path:inset(50%)}
  #song-player .state.paused svg {display:none}
  #song-player .state.paused span {position:static;clip-path:none}
  #song-player #song-title {font-size:14px}
  #song-player .time {font-size:12px}
  #song-player .tools {margin:0; grid-template-columns:auto minmax(0,1fr); gap:0 16px}
  #song-player .transport {gap:2px}
  #song-player #song-seek {grid-row:1; grid-column:1/-1; height:32px}
  #song-player .volume-row {gap:6px; max-width:190px; justify-self:end}
  body.with-song .subtitle-dock {left:8px; right:8px}
}
@media (max-height:460px) {
  #song-player {padding-bottom:max(5px, env(safe-area-inset-bottom))}
  #song-player .deck {padding:5px 12px}
  #song-player .cover {height:52px}
  #song-player .tools {margin-top:0}
  body.with-song .topbar {top:5px; left:8px; right:8px}
  body.with-song .pill {font-size:11px; padding:3px 8px}
  body.with-song .subtitle-card {padding:6px 12px}
  body.with-song .sub-header {font-size:13px;margin-bottom:1px}
  body.with-song .state-badge {font-size:11px}
  body.with-song .heard-line,body.with-song .reply-line {font-size:14px}
  body.with-song .fallback-hint {display:none}
}
`;

const jump = (forward: boolean) => `
  <button type="button" data-jump="${forward ? "forward" : "back"}" aria-label="${forward ? "快轉" : "倒退"} 10 秒">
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
    <div class="cover" id="song-cover" aria-hidden="true">
      <svg class="art" viewBox="0 0 300 300" aria-hidden="true">
        <defs>
          <linearGradient id="ocean" x2=".35" y2="1"><stop stop-color="#32daca"/><stop offset=".56" stop-color="#17618f"/><stop offset="1" stop-color="#122950"/></linearGradient>
          <linearGradient id="fin" x2=".35" y2="1"><stop stop-color="#ffeaaf"/><stop offset=".8" stop-color="#ff815b"/><stop offset="1" stop-color="#e94c5a"/></linearGradient>
          <pattern id="dots" width="63" height="58" patternUnits="userSpaceOnUse">
            <circle cx="9" cy="13" r="1.4" fill="#bffff5"/><circle cx="33" cy="46" r=".9" fill="#bffff5"/>
          </pattern>
        </defs>
        <path fill="url(#ocean)" d="M0 0h300v300H0z"/>
        <path d="M-20 0Q50 28 146 10T330 28V0Z M0 48Q60 28 110 41L0 63Z" fill="#90ffdf" opacity=".38"/>
        <path d="M53 0L1 230L104 0M126 0L70 176L145 0" fill="#ecfff1" opacity=".1"/>
        <path fill="url(#dots)" opacity=".55" d="M0 0h300v300H0z"/>
        <g fill="none" stroke="#99f2e9" stroke-width="1.1" opacity=".47">
          <circle cx="154" cy="147" r="105"/><circle cx="154" cy="147" r="96"/>
          <circle cx="154" cy="147" r="87"/><circle cx="226" cy="77" r="6"/><circle cx="236" cy="59" r="3"/>
        </g>
        <g transform="rotate(-16 150 150)">
          <path fill="#ec6b59" d="M125 105Q138 68 175 76L189 105M120 187Q128 226 165 222L178 189"/>
          <path fill="url(#fin)" d="M111 142C76 102 53 105 26 77Q26 131 68 152Q28 164 18 209Q67 196 112 169Z"/>
          <path fill="url(#fin)" d="M85 154C149 43 243 92 258 151C248 219 141 233 85 154"/>
          <path fill="#fff0cb" d="M101 171Q184 215 253 161C231 217 152 224 101 171"/>
          <path fill="#ed6155" d="M167 142Q130 124 114 159Q140 174 167 142"/>
          <circle cx="218" cy="134" r="9" fill="#092f4a"/><circle cx="220" cy="131" r="3" fill="white"/>
          <path d="M228 154q7 9 15 0" fill="none" stroke="#773746" stroke-width="3" stroke-linecap="round"/>
        </g>
        <path fill="#75ebda" opacity=".4" d="M-1 262C72 200 136 297 301 207V301H0Z"/>
        <path fill="#0b2945" opacity=".78" d="M-1 244C62 287 168 218 303 263V301H0Z"/>
        <path fill="none" stroke="#9df6de" stroke-width="2" d="M0 277Q89 298 170 266T325 260"/>
      </svg>
    </div>
    <div class="headline">
      <div class="state">
        <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.4">
          <path d="M2 8v4M6 4v12M10 7v6M14 2v16M18 8v4"/>
        </svg>
        <span id="song-state"></span>
      </div>
      <div id="song-title"></div>
      <div class="time"><span id="song-time"></span> / <span id="song-length"></span></div>
    </div>
    <progress id="song-progress" aria-label="播放進度"></progress>
    <div class="tools" id="song-controls" hidden>
      <div class="transport">
        ${jump(false)}
        <button type="button" id="song-toggle" aria-label="暫停">
          <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true"><path id="song-symbol" d="M8 6h6v20H8zM18 6h6v20h-6z"/></svg>
        </button>
        ${jump(true)}
      </div>
      <input id="song-seek" type="range" min="0" max="1" value="0" step="0.1" aria-label="播放位置" />
      <div class="volume-row">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M2 9h4l6-5v16l-6-5H2Z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M15 8q4 4 0 8M18 5q7 7 0 14"/></svg>
        <input id="song-volume" type="range" min="0" max="100" step="1" value="100" aria-label="全頻道歌曲音量" title="調整所有聽眾的歌曲音量" />
        <output id="song-percent" for="song-volume">100%</output>
      </div>
    </div>
    <p class="feedback" id="song-feedback" role="status"></p>
  </div>
</template>
`;

export const playerScript = `
    function createStagePlayer() {
      const dock = document.getElementById("song-player");
      const template = document.getElementById("song-template");
      const clock = t => [Math.floor(t / 60), Math.floor(t % 60)].map(n => String(n).padStart(2, "0")).join(":");
      let current = null;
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
        els.subtitleCard.classList.remove("song-only");
        dock.hidden = true;
        dock.replaceChildren();
        microphone.hide();
        document.body.classList.remove("with-song");
        resize();
      }

      // 每首歌使用自己的 DOM 及歌曲 ID。上一首拖曳到一半時換歌，放開也不會改到新歌。
      function mount(songId, videoId) {
        dock.replaceChildren(template.content.cloneNode(true));
        const byId = name => document.getElementById("song-" + name);
        const controls = byId("controls"), seek = byId("seek"), volume = byId("volume");
        const progress = byId("progress"), toggle = byId("toggle"), feedback = byId("feedback");
        const cover = byId("cover");
        cover.classList.toggle("wide", !!videoId);
        cover.parentElement.classList.toggle("listener", !songId);
        const dragging = new Set();
        let state, sampledAt;
        progress.hidden = !!songId;
        if (songId) controls.hidden = false;
        else controls.remove();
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
              const image = new Image();
              image.alt = "";
              image.onload = () => cover.appendChild(image);
              image.src = "data:image/jpeg;base64," + msg.cover;
            }
            state = msg;
            sampledAt = performance.now();
            byId("state").parentElement.classList.toggle("paused", msg.paused);
            byId("state").textContent = msg.paused ? "已暫停" : "播放中";
            byId("title").textContent = msg.title;
            byId("title").title = msg.title;
            byId("length").textContent = clock(Math.round(msg.duration));
            if (songId) {
              seek.max = Math.max(0.1, (Math.ceil(msg.duration * 10) - 1) / 10);
              if (!dragging.has(volume)) {
                volume.value = msg.volume;
                paint(volume);
              }
              toggle.setAttribute("aria-label", msg.paused ? "繼續" : "暫停");
              byId("symbol").setAttribute("d", msg.paused ? "M10 5L27 16 10 27Z" : "M8 6h6v20H8zM18 6h6v20h-6z");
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
