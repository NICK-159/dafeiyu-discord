import { existsSync, readFileSync } from "node:fs";
import { toTraditionalTaiwan } from "../core/traditional.js";
import { axes, isRecord } from "./profile.js";
import { BUILTIN_VTS_GESTURES, resolveBuiltinGesture, type Behavior } from "./behavior.js";

export interface ActionLibrary {
  actions: Map<string, Behavior>;
  /** VTS 模型名稱 → 行為 → 表情名稱或 TriggerAnimation 快捷鍵。 */
  vts: Map<string, Map<string, string>>;
}
const aliases = new Map([["greeting", "打招呼"], ["explain", "解說"], ["happy", "開心"], ["angry", "生氣"]]);
export function actionKey(s: string) {
  const key = toTraditionalTaiwan(s).trim().toLowerCase();
  return aliases.get(key) ?? resolveBuiltinGesture(key) ?? key;
}

export function selectActions(library: ActionLibrary, labels: readonly string[]) {
  const keys = [...new Set(labels.map(actionKey))];
  if (keys.some(k => ["reset", "重設", "重置"].includes(k))) return ["reset"];
  // 保留舊的 [live2d:點頭、臉紅] 寫法，主動作與附加表情各一。
  const known = keys.filter(key => library.actions.has(key));
  const primary = known.find(key => library.actions.get(key)?.gesture) ?? known[0];
  if (!primary) return [];
  const extra = known.find(key => key !== primary && !library.actions.get(key)?.gesture);
  return extra ? [primary, extra] : [primary];
}

/** 合併姿態偏移時保留主動作，附加表情缺少原生檔案時仍有通用姿態。 */
export function overlayBehavior(primary: Behavior, extra?: Behavior): Behavior {
  if (!extra || extra.gesture) return primary;
  return { ...primary, duration: Math.max(primary.duration, extra.duration),
    mirror: primary.mirror || extra.mirror, pose: { ...primary.pose, ...extra.pose } };
}

export function buildActions(data: unknown = {}): ActionLibrary {
  const actions = new Map<string, Behavior>();
  for (const gesture of BUILTIN_VTS_GESTURES) actions.set(gesture, { gesture, duration: 2.2, pose: {} });
  actions.set("打招呼", { gesture: "點頭", duration: 1.5, pose: { smile: 0.55 } });
  actions.set("解說", { gesture: "湊近", duration: 2, pose: { browLeft: 0.12, browRight: 0.12 } });
  actions.set("開心", { duration: 2.4, pose: { smile: 0.65, headRoll: 0.16 }, mirror: true });
  actions.set("無奈", { duration: 2.5, pose: { smile: -0.45, eyeOpenLeft: -0.35, eyeOpenRight: -0.35, headRoll: -0.18 } });
  actions.set("生氣", { duration: 2.6, pose: { smile: -0.7, browLeft: -0.5, browRight: -0.5, headPitch: -0.12 } });
  actions.set("委屈", { duration: 2.6, pose: { smile: -0.55, gazeY: -0.35, headPitch: -0.26 } });
  actions.set("臉紅", { duration: 2, pose: { gazeX: 0.4, headPitch: -0.15 }, mirror: true });
  actions.set("愛心眼", { duration: 2, pose: { smile: 0.6 } });
  const vts: ActionLibrary["vts"] = new Map();
  if (!isRecord(data)) return { actions, vts };
  if (isRecord(data.actions)) {
    for (const [key, value] of Object.entries(data.actions)) {
      if (!isRecord(value) || !/^[\p{L}\p{N}_-]{1,24}$/u.test(key) || actions.size >= 64) continue;
      const pose: Behavior["pose"] = {};
      for (const axis of axes) {
        const v = isRecord(value.pose) ? value.pose[axis] : undefined;
        if (axis !== "mouthOpen" && typeof v === "number" && Number.isFinite(v)) pose[axis] = Math.min(1, Math.max(-1, v));
      }
      const duration = typeof value.duration === "number" ? Math.max(0.2, Math.min(30, value.duration)) : 2;
      const gesture = typeof value.gesture === "string" ? resolveBuiltinGesture(value.gesture) : null;
      actions.set(actionKey(key), { pose, duration, mirror: value.mirror === true, gesture: gesture ?? undefined });
    }
  }
  if (isRecord(data.vts)) {
    for (const [model, aliases] of Object.entries(data.vts)) {
      if (!isRecord(aliases)) continue;
      const map = new Map<string, string>();
      for (const [key, target] of Object.entries(aliases)) {
        if (typeof target === "string" && target.trim()) map.set(actionKey(key), target);
      }
      vts.set(model, map);
    }
  }
  return { actions, vts };
}

export function loadActions(file: string, legacyAliases: string[] = [], exclude: string[] = []): ActionLibrary {
  let library = buildActions();
  try {
    if (existsSync(file)) library = buildActions(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  } catch {
    console.warn("[Live2D] 無法讀取自訂行為，已使用內建行為。");
  }
  for (const key of legacyAliases.map(actionKey)) {
    if (/^[\p{L}\p{N}_-]{1,24}$/u.test(key) && !library.actions.has(key)) {
      library.actions.set(key, { duration: 2, pose: {} });
    }
  }
  const blocked = exclude.map(actionKey).filter(Boolean);
  for (const key of library.actions.keys()) {
    if (blocked.some(part => key.includes(part))) library.actions.delete(key);
  }
  return library;
}

export function actionPrompt(library: ActionLibrary) {
  return [
    "【Live2D】情緒契合時可在句首用 [live2d:行為]，系統會自動移除標籤。",
    "可用頓號組合一個動作與一個表情，或以 [live2d:reset] 恢復。可用行為為 " + [...library.actions.keys()].join("、"),
  ].join("\n");
}
