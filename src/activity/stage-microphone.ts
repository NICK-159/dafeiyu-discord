// 立麥是獨立的舞台道具，放在角色前方與字幕後方，不改寫 Cubism 參數。
export const microphoneStyle = `
#stage-mic {
  position:fixed; inset:0 0 var(--song-space, 0px); z-index:10; overflow:hidden;
  pointer-events:none; visibility:hidden; transition:visibility 0s .28s;
}
#stage-mic .lift {height:100%; transform:translateY(100%); transition:transform .26s ease-in}
#stage-mic.raised {visibility:visible; transition:none}
#stage-mic.raised .lift {transform:none; transition:transform .52s cubic-bezier(.19,.92,.29,1.08)}
#mic-stand {position:absolute; top:0; left:0; overflow:visible; transform-origin:0 0}
@media (prefers-reduced-motion:reduce) {
  #stage-mic, #stage-mic.raised .lift, #stage-mic .lift {transition:none}
}
`;

// 以支架轉軸為座標原點。銀色網罩、金屬管、藍寶石扣和角色的服裝配色一致。
export const microphoneMarkup = `
<div id="stage-mic" aria-hidden="true">
  <div class="lift">
    <svg id="mic-stand" width="1" height="1" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="mic-metal">
          <stop stop-color="#25324c"/><stop offset=".16" stop-color="#7692b7"/><stop offset=".31" stop-color="#f7fcff"/>
          <stop offset=".49" stop-color="#c1d4e9"/><stop offset=".76" stop-color="#6980a0"/><stop offset="1" stop-color="#253653"/>
        </linearGradient>
        <linearGradient id="mic-blue">
          <stop stop-color="#101631"/><stop offset=".22" stop-color="#385481"/><stop offset=".31" stop-color="#5978aa"/>
          <stop offset=".42" stop-color="#294571"/><stop offset=".8" stop-color="#121c3c"/><stop offset="1" stop-color="#2c4063"/>
        </linearGradient>
        <linearGradient id="mic-gold">
          <stop stop-color="#9a6b3e"/><stop offset=".28" stop-color="#ffefb5"/><stop offset=".52" stop-color="#e6ae5e"/>
          <stop offset=".87" stop-color="#a06d37"/><stop offset="1" stop-color="#ffdc8c"/>
        </linearGradient>
        <radialGradient id="mic-grille" cx=".32" cy=".22" r=".82">
          <stop stop-color="#fff"/><stop offset=".36" stop-color="#c4dcf1"/><stop offset=".72" stop-color="#647fa5"/><stop offset="1" stop-color="#1f2d51"/>
        </radialGradient>
        <pattern id="mic-mesh" width="5" height="5" patternUnits="userSpaceOnUse">
          <path d="M0 0L5 5M0 5L5 0" stroke="#142641" stroke-width="1.65" opacity=".82"/>
        </pattern>
      </defs>
      <g stroke="#0b152e" stroke-width="1.5">
        <path d="M-5 0H5V3200H-5Z" fill="url(#mic-metal)"/>
        <rect x="-8" y="12" width="16" height="30" rx="4" fill="url(#mic-blue)"/>
        <path d="M-7 38H7V42H-7Z" fill="url(#mic-gold)" stroke="none"/>
        <path d="M-7 131H7V3200H-7Z" fill="url(#mic-blue)"/>
        <rect x="-10" y="110" width="20" height="32" rx="4" fill="url(#mic-blue)"/>
        <path d="M-10 116H10V120H-10Z" fill="url(#mic-gold)" stroke="none"/>
        <g transform="rotate(-52) translate(0 -142)">
          <path d="M-17 21H17L10 168Q10 172 6 172H-6Q-10 172-10 168Z" fill="url(#mic-blue)"/>
          <path d="M-14 33H14L13 44H-13Z" fill="url(#mic-gold)"/>
          <path id="mic-light" d="M-14 35H14V41H-14Z" fill="#6cffff" stroke="none"/>
          <rect x="-4" y="56" width="8" height="19" rx="4" fill="#0d1936"/>
          <rect x="-2.5" y="58" width="5" height="8" rx="2" fill="#a5bfe1" stroke="none"/>
          <path d="M-10 161H10V165H-10Z" fill="url(#mic-metal)" stroke="none"/>
          <rect x="-24" y="-26" width="48" height="54" rx="22" fill="url(#mic-grille)"/>
          <rect x="-23" y="-25" width="46" height="52" rx="21" fill="url(#mic-mesh)" stroke="none"/>
          <rect x="-25" y="-2" width="50" height="6" rx="2" fill="url(#mic-metal)"/>
          <path d="M-20 20H20L17 32H-17Z" fill="url(#mic-blue)"/>
          <path d="M-19 25H19V28H-19Z" fill="url(#mic-gold)" stroke="none"/>
          <rect x="-16" y="117" width="32" height="38" rx="6" fill="url(#mic-blue)"/>
          <path d="M-16 121H16V125H-16Z" fill="url(#mic-metal)" stroke="none"/>
        </g>
        <circle r="16" fill="url(#mic-blue)"/>
        <path d="M0 -13L11 0L0 13L-11 0Z" fill="url(#mic-gold)"/>
        <path d="M0 -9L7 0L0 9L-7 0Z" fill="#2476d9" stroke="none"/>
        <path d="M0 -9L0 0H-7Z" fill="#a1f8ff" stroke="none"/>
      </g>
    </svg>
  </div>
</div>
`;

export const microphoneScript = `
    function createMicrophone() {
      const layer = document.getElementById("stage-mic");
      const stand = document.getElementById("mic-stand");
      const ring = document.getElementById("mic-light");
      let raised = false, paused = false, previousLight = -1;

      // 只在開唱及版面變更時定位。角色呼吸、轉頭時，落地支架仍固定在舞台上。
      function mouthPosition(model) {
        const internal = model.internalModel;
        const core = internal?.coreModel?._model;
        const parts = stageState.mouthParts;
        if (!parts?.length || !core?.drawables?.parentPartIndices || !internal.getDrawableBounds) return;
        const indices = new Set(parts.map(id => core.parts.ids.indexOf(id)).filter(i => i >= 0));
        const draw = core.drawables;
        for (let i = 0; i < draw.count; i++) {
          if (!indices.has(draw.parentPartIndices[i]) || draw.opacities[i] < 0.5) continue;
          const b = internal.getDrawableBounds(i);
          const center = new window.PIXI.Point(b.x + b.width / 2, b.y + b.height / 2);
          const point = model.toGlobal(internal.localTransform.apply(center));
          if (Number.isFinite(point.x) && Number.isFinite(point.y)) return point;
        }
      }

      function place() {
        if (!raised) return;
        const model = stageState.live2dModel;
        let x, y, diameter;
        if (model) {
          const height = (model.internalModel?.originalHeight || 1000) * baseModelScale;
          let mouth;
          try { mouth = mouthPosition(model); } catch { /* 不同 Cubism 版本用模型比例估算 */ }
          x = mouth?.x ?? baseModelX;
          y = mouth?.y ?? baseModelY - height * 0.27;
          diameter = Math.min(60, Math.max(15, height * 0.031));
        } else {
          const mouth = els.avatarMouth.getBoundingClientRect();
          x = mouth.left + mouth.width / 2;
          y = mouth.top + mouth.height / 2;
          diameter = Math.min(46, Math.max(24, els.avatarOrb.offsetWidth * 0.235));
        }
        // 網罩中心在轉軸左上方 (112, 87)，讓嘴型與網罩之間留一點空間。
        const scale = diameter / 48;
        const left = Math.min(window.innerWidth - 20 * scale, x + 150 * scale);
        const top = y + 114 * scale;
        stand.style.transform = "translate(" + left + "px," + top + "px) scale(" + scale + ")";
      }

      window.addEventListener("resize", place);
      return {
        place,
        show(isPaused) {
          paused = isPaused;
          if (raised) return;
          raised = true;
          place();
          layer.classList.add("raised");
        },
        hide() {
          raised = false;
          layer.classList.remove("raised");
        },
        light(level) {
          if (!raised) return;
          const brightness = paused ? 0 : Math.round(4 + 6 * level);
          if (brightness === previousLight) return;
          previousLight = brightness;
          ring.style.opacity = String(brightness / 10);
        }
      };
    }
`;
