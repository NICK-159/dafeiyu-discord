/** 只有開啟本機預覽且取得 dev-auth 資料的頁面會建立試配面板。 */
export const previewScript = `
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
  #model-preview small { overflow-wrap: anywhere; display: block; margin-top: 9px; color: #a4bed1; }
`;
