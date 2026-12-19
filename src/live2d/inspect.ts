import path from "node:path";
import { loadEnv, PROJECT_ROOT } from "../config.js";
import { loadActivityModelCatalog } from "../activity/model-catalog.js";
import { ActivityStageHub } from "../activity/stage-hub.js";
import { ActivityServer } from "../activity/activity-server.js";
import { loadActions } from "./actions.js";

loadEnv();
const args = process.argv.slice(2);
const selection = args.find(v => !v.startsWith("--")) || process.env.ACTIVITY_MODEL_DIR;
if (!selection) {
  console.error("請指定模型資料夾或 .model3.json，或設定 ACTIVITY_MODEL_DIR。");
  process.exitCode = 1;
} else {
  const excluded = (process.env.VTS_EXCLUDE_ACTIONS ?? "").split(/[,，\n]+/).map(v => v.trim()).filter(Boolean);
  const model = loadActivityModelCatalog(selection, excluded, path.join(PROJECT_ROOT, "data/live2d-cache"));
  if (!model) {
    console.error("找不到唯一的模型入口，或模型資料格式無效。請直接指定 .model3.json 並檢查各 JSON 檔。");
    process.exitCode = 1;
  } else {
    const aliases = (process.env.VTS_EXPRESSIONS ?? "").split(/[,，\n]+/).map(e => e.split("=")[0] ?? "");
    const actions = loadActions(path.join(PROJECT_ROOT, "data/live2d-behaviors.json"), aliases, excluded);
    const profile = model.profile;
    console.log(model.cacheHit ? "已載入本機描述檔" : "模型分析完成");
    console.log("顯示資訊參數 %d，物理輸出 %d，表情 %d，原生動畫 %d",
      profile.detected.length, profile.outputs.length, model.expressions.length, model.motions.length);
    console.log("已指定表情 %d，已指定動畫 %d，可預覽行為 %d",
      Object.keys(profile.expressions).length, Object.keys(profile.motions).length, actions.actions.size);
    for (const label of new Set([...Object.keys(profile.expressions), ...Object.keys(profile.motions)])) {
      if (!actions.actions.has(label)) profile.warnings.push("一項映射尚未定義通用行為");
    }
    for (const warning of profile.warnings) console.warn("△ " + warning);
    console.log("請用 --preview 在本機確認實際綁定、方向及幅度。");
    if (args.includes("--preview")) {
      const hub = new ActivityStageHub({ modelCatalog: model, actions });
      const server = new ActivityServer({
        host: "127.0.0.1", port: 0, fadeMs: 4000, clientId: "", clientSecret: "",
        vendorDir: process.env.ACTIVITY_VENDOR_DIR || path.join(PROJECT_ROOT, "data/activity-vendor"),
        allowDevPreview: true, hub, modelCatalog: model, authorizeMember: () => ({ allowed: false }),
        onLog: () => {},
      });
      await server.start();
      console.log("本機預覽 %s （Ctrl+C 結束）", server.url);
      process.once("SIGINT", () => { hub.dispose(); void server.stop(); });
    }
  }
}
