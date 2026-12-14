// 同源靜態介面。曲名一律走 textContent，不載入第三方圖片或音訊。
export const playerStyle = `
#song-player[hidden], #song-player [hidden] { display:none }
#song-player {
  --mint:#63f1d4; --dim:#a8bed0; --surface:#152b40;
  position:fixed; inset:0; z-index:30; overflow:auto; display:flex;
  padding:clamp(12px,3vmin,32px);
  background:radial-gradient(ellipse at 18% 15%,#123e4c,transparent 62%),
    radial-gradient(ellipse at 90% 100%,#21315b,transparent 58%),#060f1e;
  font: 15px/1.5 "Microsoft JhengHei","PingFang TC",sans-serif;
}
#song-player .deck {
  margin:auto; width:min(100%,840px); border-radius:28px; padding:clamp(18px,3vw,32px);
  background:linear-gradient(120deg,#11283b,#0a1729); border:1px solid #ffffff1f;
  box-shadow:0 24px 90px #020c1b70;
}
#song-player header, #song-player .volume-row, #song-player .time-row,
#song-player .transport, #song-player .brand { display:flex; align-items:center; gap:12px }
#song-player header {justify-content:space-between; margin-bottom:22px; font-weight:700}
#song-player .brand {letter-spacing:.04em; gap:9px}
#song-player .brand svg {width:30px;color:var(--mint)}
#song-player .status {color:var(--mint); font-size:13px; display:flex;align-items:center;gap:8px}
#song-player .status:before {content:"";width:7px;height:7px;background:currentColor;border-radius:50%}
#song-player .layout {display:grid;grid-template-columns:minmax(0, 4fr) minmax(0, 6fr);align-items:center;gap:clamp(18px,4vw,40px)}
#song-player .art {width:100%; border-radius:17px;display:block; aspect-ratio:1}
#song-player .controls {min-width:0; padding:0; margin:0; border:0}
#song-player h1 {font-size:clamp(20px,2.6vw,28px);line-height:1.42;letter-spacing:.015em;margin:0 0 14px;
  overflow-wrap:anywhere;max-height:4.3em;overflow:auto}
#song-player .time-row {font: 13px/1.3 ui-monospace,monospace;justify-content:space-between;color:var(--dim)}
#song-player .time-row output { color:var(--mint) }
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
#song-player .transport {justify-content:center;gap:clamp(14px,4vw,36px);margin:16px 0 14px}
#song-player button {display:grid; place-items:center; width:48px; height:48px; border:0; cursor:pointer;
  background:transparent; color:#e2f1fa; border-radius:50%; padding:0}
#song-player button:hover {background:#ffffff12}
#song-player button:active {transform:scale(.95)}
#song-player button svg {width:32px;height:32px}
#song-player #song-toggle {width:62px;height:62px;color:#082338;background:var(--mint);box-shadow:0 6px 22px #36e3be25}
#song-player .volume-row svg {width:22px;flex:none}
#song-player .volume-row output {min-width:4ch;text-align:right;font:14px ui-monospace,monospace}
#song-player .hint {color:var(--dim);font-size:12px; margin:4px 0 0; text-align:center}
#song-player fieldset:disabled {opacity:.55; pointer-events:none}
#song-player .feedback {text-align:center;color:#fed48c;font-size:14px;margin:14px 0 0}
#song-player .feedback:empty {display:none}
@media (max-width:620px) {
  #song-player .deck {max-width:420px;border-radius:22px}
  #song-player .layout {grid-template-columns:minmax(0,1fr);gap:18px}
  #song-player .art {width:min(100%,30vh,255px);margin:auto}
  #song-player h1 {text-align:center;margin-bottom:6px}
  #song-player header {margin-bottom:16px}
}
@media (max-height:460px) {
  #song-player .deck {padding:14px 20px}
  #song-player header {margin-bottom:8px}
  #song-player .art {max-width:62vh;margin:auto}
  #song-player h1 {max-height:2.9em;margin:0}
  #song-player .transport {margin:4px 0}
  #song-player #song-toggle {width:48px;height:48px}
}
@media (max-height:460px) and (max-width:620px) {#song-player .art {display:none}}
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
<section id="song-player" hidden aria-label="大肥魚私人播放器">
  <div class="deck">
    <header>
      <div class="brand"><svg viewBox="0 0 36 24" fill="currentColor" aria-hidden="true">
        <path d="M8 9Q22 -5 35 12Q22 29 8 15L1 20V4Z"/><circle cx="26" cy="10" r="2" fill="#0a1729"/>
      </svg>大肥魚 · 私人播放器</div>
      <div class="status" id="song-state" role="status">連線中</div>
    </header>
    <div class="layout">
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
      <fieldset class="controls" id="song-controls" disabled>
        <h1 id="song-title">正在取得歌曲…</h1>
        <input id="song-seek" type="range" min="0" max="1" value="0" step="0.1" aria-label="播放位置" />
        <div class="time-row"><output id="song-time" for="song-seek">00:00</output><span id="song-length">00:00</span></div>
        <div class="transport">
          ${jump(false)}
          <button type="button" id="song-toggle" aria-label="暫停">
            <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true"><path id="song-symbol" d="M8 6h6v20H8zM18 6h6v20h-6z"/></svg>
          </button>
          ${jump(true)}
        </div>
        <div class="volume-row">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M2 9h4l6-5v16l-6-5H2Z"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M15 8q4 4 0 8M18 5q7 7 0 14"/></svg>
          <input id="song-volume" type="range" min="0" max="100" step="1" value="100" aria-label="頻道播放音量" />
          <output id="song-percent" for="song-volume">100%</output>
        </div>
        <p class="hint">音量調整會影響同語音頻道的所有聽眾</p>
      </fieldset>
    </div>
    <p id="song-feedback" class="feedback" role="status"></p>
  </div>
</section>
`;

export const playerScript = `
    function songPlayer() {
      const byId = name => document.getElementById("song-" + name);
      const controls = byId("controls"), seek = byId("seek"), volume = byId("volume");
      const toggle = byId("toggle"), status = byId("state"), feedback = byId("feedback");
      const clock = t => [Math.floor(t / 60), Math.floor(t % 60)].map(n => String(n).padStart(2, "0")).join(":");
      let state, sampledAt, ended = false;
      const dragging = new Set();
      byId("player").hidden = false;
      document.title = "大肥魚私人播放器";

      function send(action, value) {
        const ws = stageState.ws;
        if (!state || ended || controls.disabled || !ws || ws.readyState !== 1) return;
        feedback.textContent = "";
        ws.send(JSON.stringify({ action, value }));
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
          if (!state || !Number.isFinite(value)) return;
          if (input === seek) {
            state.position = value;
            sampledAt = performance.now();
          }
          send(action, value);
        });
      }
      bind(seek, "seek");
      bind(volume, "volume");
      toggle.onclick = () => send(state.paused ? "resume" : "pause");
      for (const button of controls.querySelectorAll("[data-jump]")) button.onclick = () => send(button.dataset.jump);

      function tick() {
        if (!state || controls.disabled || ended) return;
        const elapsed = (performance.now() - sampledAt) / 1000;
        if (elapsed > 5) {
          controls.disabled = true;
          status.textContent = "等待同步";
          return;
        }
        if (dragging.has(seek)) return;
        seek.value = Math.min(state.duration, state.position + (state.paused ? 0 : elapsed));
        paint(seek);
      }
      const timer = setInterval(tick, 100);

      return {
        disconnect() {
          if (ended) return;
          dragging.clear();
          controls.disabled = true;
          status.textContent = "重新連線中";
        },
        receive(msg) {
          if (ended) return;
          if (msg.type === "player_end") {
            ended = true;
            clearInterval(timer);
            controls.disabled = true;
            status.textContent = "已結束";
            feedback.textContent = "這首歌的控制已結束，請回到 Discord 查看點歌訊息。";
            stageState.reconnectStopped = true;
            stageState.ws?.close();
            return;
          }
          if (msg.type === "player_error") {
            feedback.textContent = msg.error;
            return;
          }
          if (msg.type !== "player") return;
          state = msg;
          sampledAt = performance.now();
          controls.disabled = false;
          status.textContent = msg.paused ? "已暫停" : "播放中";
          byId("title").textContent = msg.title;
          byId("length").textContent = clock(Math.round(msg.duration));
          seek.max = Math.max(0.1, (Math.ceil(msg.duration * 10) - 1) / 10);
          if (!dragging.has(volume)) {
            volume.value = msg.volume;
            paint(volume);
          }
          toggle.setAttribute("aria-label", msg.paused ? "繼續" : "暫停");
          byId("symbol").setAttribute("d", msg.paused ? "M10 5L27 16 10 27Z" : "M8 6h6v20H8zM18 6h6v20h-6z");
          tick();
        }
      };
    }
`;
