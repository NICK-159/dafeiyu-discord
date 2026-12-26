import { demoSong } from "../live2d/performance.js";

/** 只有開啟本機預覽且取得 dev-auth 資料的頁面會建立試配面板。 */
export const previewScript = `
    const demoSong = ${demoSong.toString()};
    function setupPreview(info, bindings) {
      if (!info.preview) return;
      const panel = document.createElement("details");
      panel.id = "model-preview";
      panel.open = true;
      panel.innerHTML = '<summary>本機試配</summary>' +
        '<div><select aria-label="預覽行為"></select><button type="button">預覽動作</button></div>' +
        '<label>表情<select aria-label="表情"></select></label>' +
        '<label>動畫<select aria-label="動畫"></select></label>' +
        '<label>控制軸<select aria-label="校正控制軸"></select></label>' +
        '<input type="range" min="-1" max="1" step="0.01" value="0" aria-label="測試強度">' +
        '<div><button type="button" class="sing">試唱</button><select class="song" aria-label="試唱歌曲"></select></div>' +
        '<div><select class="tempo" aria-label="試唱速度"></select><span class="part"></span></div>' +
        '<div><input type="range" class="seek" min="0" max="1" step="0.1" value="0" disabled aria-label="播放位置">' +
        '<span class="clock"></span></div>' +
        '<div><label><input type="checkbox" class="legacy">只用舊動畫</label>' +
        '<label><input type="checkbox" class="sound" checked>聲音</label>' +
        '<label><input type="checkbox" class="effects" checked>舞台效果</label>' +
        '<label><input type="checkbox" class="scenes" checked>編排</label>' +
        '<label><input type="checkbox" class="vowels" checked>母音嘴型</label>' +
        '<label><input type="checkbox" class="lyric-toggle" checked>歌詞</label></div>' +
        '<label>燈光色<select class="tint" aria-label="燈光色"></select></label>' +
        '<div class="info" hidden></div>' +
        '<label>設定片段<textarea aria-label="設定片段" readonly rows="5"></textarea></label>' +
        '<small></small>';
      panel.querySelector("small").textContent = "只在本頁試播。將片段合併到 " + info.settingsFile + " 才會生效。";
      document.body.append(panel);
      const [select, face, motion, axis] = panel.querySelectorAll("select");
      const value = panel.querySelector("input");
      const output = panel.querySelector("textarea");
      select.add(new Option("重設", ""));
      for (const item of info.preview) select.add(new Option(item.name, item.name));
      face.add(new Option("無", ""));
      motion.add(new Option("無", ""));
      for (const file of info.previewFiles.expressions) face.add(new Option(file, file));
      for (const file of info.previewFiles.motions) motion.add(new Option(file, file));
      function snippet() {
        const data = { version: 1 };
        if (select.value && face.value) data.expressions = { [select.value]: face.value };
        if (select.value && motion.value) data.motions = { [select.value]: motion.value };
        output.value = JSON.stringify(data, null, 2);
      }
      select.onchange = () => {
        const item = info.preview.find(a => a.name === select.value);
        motion.value = item?.motion || "";
        face.value = item?.expression || "";
        motion.disabled = face.disabled = !item;
        snippet();
      };
      select.onchange();
      face.onchange = motion.onchange = snippet;
      panel.querySelector("button").onclick = () => {
        const item = info.preview.find(a => a.name === select.value);
        axis.value = "";
        stageState.calibrate = null;
        stageState.activeGesture = item ? { ...item, motion: motion.value, startedAt: performance.now(), side: 1 } : null;
        void loadMotion(motion.value);
        void loadExpressionFiles(face.value ? [face.value] : []);
      };
      // 試唱不經伺服器，直接餵合成的嘴型與表演譜。舊動畫以關掉人聲標記重現，不另設開關。
      const sing = panel.querySelector(".sing");
      const legacy = panel.querySelector(".legacy");
      const part = panel.querySelector(".part");
      const tempo = panel.querySelector(".tempo");
      const sound = panel.querySelector(".sound");
      for (const bpm of [80, 100, 128, 170]) tempo.add(new Option(bpm + " BPM", bpm, bpm === 100, bpm === 100));
      const song = panel.querySelector(".song");
      const seek = panel.querySelector(".seek");
      const clock = panel.querySelector(".clock");
      const summary = panel.querySelector(".info");
      const two = n => String(n).padStart(2, "0");
      const stamp = seconds => Math.floor(seconds / 60) + ":" + two(Math.floor(seconds % 60));
      const showInfo = text => {
        summary.hidden = !text;
        summary.textContent = text || "";
      };
      song.add(new Option("合成示範", ""));
      fetch(apiUrl("/api/preview/songs")).then(res => res.json()).then(data => {
        for (const item of data.songs || []) {
          const day = new Date(item.modifiedAt);
          song.add(new Option((day.getMonth() + 1) + "/" + day.getDate() + " " + two(day.getHours()) + ":" + two(day.getMinutes()) +
            " · " + stamp(item.seconds), item.hash));
        }
        showInfo(data.hint ? "沒有可試唱的真實歌曲：" + data.hint : "");
      }).catch(() => {});
      let demo = null;
      let demoTimer = 0;
      let demoAudio = null;
      let demoRun = 0;
      const demoActive = () => demo && stageState.lipSync?.id === demo.id;
      // 聲音直接照合成歌曲的拍點、音高和嘴型音量發聲。整首一次排進 AudioContext，停止時關閉它，已排程的聲音隨之清掉。
      function playDemoAudio(song) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        const ctx = new Ctx();
        void ctx.resume();
        const master = ctx.createGain();
        master.gain.value = sound.checked ? 0.25 : 0;
        master.connect(ctx.destination);
        const perf = song.performance;
        const t0 = ctx.currentTime + 0.15;
        const end = t0 + song.durationMs / 1000;
        const hertz = midi => 440 * Math.pow(2, (midi - 69) / 12);
        const noise = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.06), ctx.sampleRate);
        const samples = noise.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
        const bright = ctx.createBiquadFilter();
        bright.type = "highpass";
        bright.frequency.value = 7000;
        bright.connect(master);
        perf.beats.forEach((ms, i) => {
          const next = perf.beats[i + 1];
          if (next === undefined) return;
          // 大鼓落在拍點，偶數拍較重；反拍一聲 hi-hat
          const at = t0 + ms / 1000;
          const kick = ctx.createOscillator(), kickGain = ctx.createGain();
          kick.frequency.setValueAtTime(150, at);
          kick.frequency.exponentialRampToValueAtTime(45, at + 0.12);
          kickGain.gain.setValueAtTime(i % 2 ? 0.55 : 0.9, at);
          kickGain.gain.exponentialRampToValueAtTime(0.001, at + 0.24);
          kick.connect(kickGain).connect(master);
          kick.start(at);
          kick.stop(at + 0.26);
          const off = t0 + (ms + next) / 2000;
          const hat = ctx.createBufferSource(), hatGain = ctx.createGain();
          hat.buffer = noise;
          hatGain.gain.setValueAtTime(0.22, off);
          hatGain.gain.exponentialRampToValueAtTime(0.001, off + 0.05);
          hat.connect(hatGain).connect(bright);
          hat.start(off);
        });
        // 主唱音量每格線性銜接，和嘴型的內插一致，音符之間不會爆音。音高在漸變起點就換，起音才不會從上一個音滑上來。
        const voice = ctx.createOscillator(), voiceGain = ctx.createGain(), soft = ctx.createBiquadFilter();
        const step = song.frameMs / 1000;
        voice.type = "triangle";
        soft.type = "lowpass";
        soft.frequency.value = 2600;
        voiceGain.gain.setValueAtTime(0, t0);
        song.values.forEach((level, i) => {
          const midi = perf.pitch[i];
          if (midi > 0) voice.frequency.setValueAtTime(hertz(midi), Math.max(t0, t0 + (i - 1) * step));
          if (i > 0) voiceGain.gain.linearRampToValueAtTime(midi > 0 ? level * 0.5 : 0, t0 + i * step);
        });
        voiceGain.gain.linearRampToValueAtTime(0, end);
        voice.connect(soft).connect(voiceGain).connect(master);
        voice.start(t0);
        voice.stop(end + 0.05);
        // 副歌墊一層和聲，聽得出段落
        song.sections.forEach((section, i) => {
          if (section[1] !== "副歌") return;
          const from = t0 + section[0] / 1000;
          const to = i + 1 < song.sections.length ? t0 + song.sections[i + 1][0] / 1000 : end;
          for (const midi of [48, 55, 64]) {
            const pad = ctx.createOscillator(), padGain = ctx.createGain();
            pad.frequency.value = hertz(midi);
            padGain.gain.setValueAtTime(0, from);
            padGain.gain.linearRampToValueAtTime(0.13, from + 0.4);
            padGain.gain.setValueAtTime(0.13, to - 0.4);
            padGain.gain.linearRampToValueAtTime(0, to);
            pad.connect(padGain).connect(master);
            pad.start(from);
            pad.stop(to + 0.05);
          }
        });
        return { ctx, master, t0, level: 0.25 };
      }
      // 歌曲開頭從喇叭出來的時刻，換算到 performance.now() 的時間軸
      function demoAudioStart(audio) {
        if (audio.element) {
          // 媒體位置是送進輸出裝置的位置，聽到時還要再晚一個輸出延遲
          const latency = audio.ctx ? audio.ctx.outputLatency || audio.ctx.baseLatency || 0 : 0;
          return performance.now() + (latency - audio.element.currentTime) * 1000;
        }
        const stamp = audio.ctx.getOutputTimestamp ? audio.ctx.getOutputTimestamp() : null;
        if (stamp && stamp.contextTime > 0 && stamp.performanceTime > 0) {
          return stamp.performanceTime + (audio.t0 - stamp.contextTime) * 1000;
        }
        const latency = audio.ctx.outputLatency || audio.ctx.baseLatency || 0;
        return performance.now() + (audio.t0 - audio.ctx.currentTime + latency) * 1000;
      }
      function stopDemo() {
        demoRun++;
        clearInterval(demoTimer);
        if (demoAudio) {
          if (demoAudio.element) {
            demoAudio.element.onended = null;
            demoAudio.element.pause();
            demoAudio.element.removeAttribute("src");
            demoAudio.element.load();
          }
          demoAudio.master?.disconnect();
          demoAudio.ctx?.close().catch(() => {});
          demoAudio = null;
        }
        seek.disabled = true;
        seek.value = 0;
        clock.textContent = "";
        if (demoActive()) {
          stageState.lipSync = null;
          stageState.smoothedMouth = 0;
        }
        stageState.singing = false;
        demo = null;
        sing.textContent = "試唱";
        part.textContent = "";
      }
      function startDemo() {
        demo = { id: "demo-" + Date.now(), startedAt: Date.now(), ...demoSong(Number(tempo.value) || 100) };
        try { demoAudio = playDemoAudio(demo); } catch { demoAudio = null; }
        stageState.lipSync = { ...demo, vocal: !legacy.checked };
        stageState.lipSyncLocalStart = demoAudio ? demoAudioStart(demoAudio) : performance.now();
        stageState.singing = true;
        sing.textContent = "停止";
        showInfo("");
        seek.max = demo.durationMs / 1000;
        demoTimer = setInterval(demoTick, 100);
      }
      function demoTick() {
        if (!demoActive()) return stopDemo();
        if (demoAudio) {
          // 裝置回報的輸出時間要播放後才準，持續對回聲音的時鐘
          const drift = demoAudioStart(demoAudio) - stageState.lipSyncLocalStart;
          if (demoAudio.element) {
            // 拖曳或卡頓造成的大偏差直接對齊；媒體位置本身有幾毫秒抖動，小偏差慢慢收斂才不會傳到動作上
            stageState.lipSyncLocalStart += Math.abs(drift) > 60 ? drift : drift * 0.25;
          } else if (Math.abs(drift) > 8) {
            stageState.lipSyncLocalStart += drift;
          }
        }
        const at = performance.now() - stageState.lipSyncLocalStart;
        if (at >= demo.durationMs) return stopDemo();
        if (demo.sections) part.textContent = demo.sections.filter(s => s[0] <= at).pop()?.[1] || "";
        clock.textContent = stamp(Math.max(0, at) / 1000) + " / " + stamp(demo.durationMs / 1000);
        if (!seek.matches(":active")) seek.value = Math.max(0, at) / 1000;
      }
      function describeSong(timeline) {
        const perf = timeline.performance;
        if (!perf) return (timeline.note || "沒有表演譜") + "。只有樂句演出。";
        const gaps = perf.beats.slice(1).map((beat, i) => beat - perf.beats[i]).sort((a, b) => a - b);
        return (gaps.length ? "約 " + Math.round(60000 / gaps[gaps.length >> 1]) + " BPM，拍點 " + perf.beats.length + " 個" : "沒有拍點") +
          "；" + (perf.pitch.some(v => v > 0) ? "有音高" : "沒有音高");
      }
      // 真實歌曲：播放成品音檔，動畫時間跟著音檔的播放位置走
      async function startSong(hash) {
        const run = ++demoRun;
        const id = "song-" + Date.now();
        demo = { id };
        sing.textContent = "停止";
        part.textContent = "分析中…";
        showInfo("");
        // AudioContext 要在點擊當下建立，等資料載完才播時瀏覽器仍允許發聲
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = Ctx ? new Ctx() : null;
        const element = new Audio(apiUrl("/api/preview/songs/" + hash + "/audio"));
        element.preload = "auto";
        let master = null;
        if (ctx) {
          void ctx.resume();
          master = ctx.createGain();
          master.gain.value = sound.checked ? 1 : 0;
          ctx.createMediaElementSource(element).connect(master).connect(ctx.destination);
        } else {
          element.muted = !sound.checked;
        }
        demoAudio = { ctx, master, element, level: 1 };
        try {
          const res = await fetch(apiUrl("/api/preview/songs/" + hash + "/timeline"));
          const timeline = await res.json();
          if (!res.ok) throw new Error(timeline.error || "無法取得時間軸");
          if (run !== demoRun) return;
          if (element.readyState < 3) {
            await new Promise((resolve, reject) => {
              element.addEventListener("canplay", resolve, { once: true });
              element.addEventListener("error", () => reject(new Error("音檔無法播放")), { once: true });
            });
          }
          if (run !== demoRun) return;
          await element.play();
          if (run !== demoRun) return;
          demo = { id, durationMs: timeline.values.length * timeline.frameMs };
          stageState.lipSync = {
            id, startedAt: Date.now(), frameMs: timeline.frameMs, values: timeline.values,
            vocal: !legacy.checked, performance: timeline.performance,
          };
          stageState.lipSyncLocalStart = demoAudioStart(demoAudio);
          stageState.singing = true;
          part.textContent = "";
          showInfo(describeSong(timeline));
          // 留一點尾巴，拖到底時不會立刻被當成播完
          seek.max = Math.max(0, demo.durationMs / 1000 - 0.5);
          seek.disabled = false;
          element.onended = stopDemo;
          demoTimer = setInterval(demoTick, 100);
        } catch (error) {
          if (run !== demoRun) return;
          stopDemo();
          showInfo("無法試唱：" + (error?.message || error));
        }
      }
      seek.oninput = () => {
        if (!demoAudio?.element || !demoActive()) return;
        demoAudio.element.currentTime = Number(seek.value);
        stageState.lipSyncLocalStart = demoAudioStart(demoAudio);
      };
      song.onchange = () => {
        tempo.disabled = Boolean(song.value);
        if (demo) stopDemo();
      };
      // AudioContext 必須在點擊事件中建立，瀏覽器才允許發聲
      sing.onclick = () => demo ? stopDemo() : song.value ? void startSong(song.value) : startDemo();
      tempo.onchange = () => {
        if (!demo) return;
        stopDemo();
        startDemo();
      };
      sound.onchange = () => {
        if (demoAudio?.master) demoAudio.master.gain.setTargetAtTime(sound.checked ? demoAudio.level : 0, demoAudio.ctx.currentTime, 0.02);
        else if (demoAudio?.element) demoAudio.element.muted = !sound.checked;
      };
      const effects = panel.querySelector(".effects");
      const scenes = panel.querySelector(".scenes");
      const applyEffects = () => {
        stageState.sceneOff = legacy.checked || !scenes.checked;
        if (stageState.sceneOff) stageState.joy = { recent: [], until: -1e9 };
        stageState.fxOff = legacy.checked || !effects.checked;
        if (stageState.fxOff) { stageState.cheer = null; stageState.bowAt = 0; }
      };
      effects.onchange = scenes.onchange = applyEffects;
      // 本機的歌沒有封面，用純色圖走和點歌封面相同的取色流程
      const tint = panel.querySelector(".tint");
      for (const [name, color] of [["預設藍", ""], ["紅", "#d0142c"], ["綠", "#17b84a"], ["紫", "#7a22c9"],
        ["黃", "#f4d313"], ["近黑", "#08070a"], ["近白", "#f6f5f8"]]) tint.add(new Option(name, color));
      tint.onchange = () => {
        const swatch = document.createElement("canvas");
        swatch.width = swatch.height = 16;
        const paint = swatch.getContext("2d");
        paint.fillStyle = tint.value;
        paint.fillRect(0, 0, 16, 16);
        stageEffects.setTone({ videoId: "preview" + tint.value,
          cover: tint.value ? swatch.toDataURL("image/jpeg").split(",")[1] : undefined });
      };
      const vowels = panel.querySelector(".vowels");
      vowels.onchange = () => { stageState.vowelOff = !vowels.checked; };
      const lyricToggle = panel.querySelector(".lyric-toggle");
      lyricToggle.onchange = () => { stageState.lyricsOff = !lyricToggle.checked; };
      legacy.onchange = () => {
        applyEffects();
        if (demoActive()) stageState.lipSync = { ...stageState.lipSync, vocal: !legacy.checked };
      };
      axis.add(new Option("自動控制", ""));
      for (const name of new Set(bindings.map(b => b.axis))) {
        axis.add(new Option(name + " · " + bindings.filter(b => b.axis === name).map(b => b.id).join(", "), name));
      }
      axis.onchange = value.oninput = () => {
        value.min = bindings.find(b => b.axis === axis.value)?.unit ? "0" : "-1";
        stageState.calibrate = axis.value ? { axis: axis.value, value: Number(value.value) } : null;
      };
    }
`;

export const previewStyle = `
  #model-preview {
    position: fixed; z-index: 28; bottom: 16px; left: 16px; padding: 14px;
    width: min(292px, calc(100vw - 32px)); max-height: 70vh; overflow: auto;
    font: 13px/1.5 system-ui, sans-serif; background: #08172aeb; color: #bde7ff;
    border: 1px solid #335675; border-radius: 15px; color-scheme: dark;
  }
  #model-preview summary { font-weight: 650; cursor: pointer; }
  #model-preview div, #model-preview label { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
  #model-preview select, #model-preview button, #model-preview textarea {
    min-width: 0; padding: 6px; font-size: 12px; border-radius: 6px; border: 1px solid #335675;
    color: white; background: #132e48;
  }
  #model-preview select { flex: 1; }
  #model-preview button { color: #102034; background: #96e4fa; cursor: pointer; font-weight: 600; }
  #model-preview textarea { flex: 1; resize: vertical; user-select: text; }
  #model-preview input { width: 100%; margin: 12px 0 0; accent-color: #96e4fa; }
  #model-preview input[type="checkbox"] { width: auto; margin: 0; }
  #model-preview label:has(input[type="checkbox"]) { margin-top: 0; white-space: nowrap; }
  #model-preview div:has(> label > input[type="checkbox"]) { flex-wrap: wrap; }
  #model-preview .part, #model-preview .clock { white-space: nowrap; }
  #model-preview .seek { flex: 1; margin: 0; }
  #model-preview .info { display: block; color: #a4bed1; overflow-wrap: anywhere; }
  #model-preview .info[hidden] { display: none; }
  #model-preview small { overflow-wrap: anywhere; display: block; margin-top: 9px; color: #a4bed1; }
`;
