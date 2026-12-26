import { computeGesturePose, mixPose, cheerPose, bowWeight, bowPose } from "../live2d/behavior.js";
import { buildPhrases, sampleCue, stageTarget, easeStage, particleBudget, coverTone, allowCheer, curtainDue } from "../live2d/performance.js";
import { bindRig, applyPose } from "../live2d/profile.js";
import { chorusSections, chorusAge, planScenes, sceneAt, stepHeld, heldSample, joyCheer } from "../live2d/scenes.js";
import type { ActivityGestureEvent, ActivityLipSyncPayload } from "./stage-hub.js";

/** 只採樣 motion3 的參數曲線。支援直線、非等速貝茲、階梯及反階梯。 */
export function sampleCurve(points: number[], at: number): number | undefined {
  if (!Array.isArray(points) || points.length < 2 || !Number.isFinite(at)) return;
  let x = points[0]!, y = points[1]!;
  if (at <= x) return y;
  for (let i = 2; i < points.length;) {
    const kind = points[i++]!;
    const end = kind === 1 ? i + 4 : i;
    const nx = points[end]!, ny = points[end + 1]!;
    if (!(nx >= x) || !Number.isFinite(ny)) return;
    if (at < nx) {
      if (kind === 0) return y + (ny - y) * (at - x) / (nx - x);
      if (kind === 2) return y;
      if (kind === 3) return ny;
      if (kind !== 1) return;
      let lo = 0, hi = 1;
      for (let j = 0; j < 14; j++) {
        const t = (lo + hi) / 2, u = 1 - t;
        const time = x * u ** 3 + 3 * points[i]! * u * u * t + 3 * points[i + 2]! * u * t * t + nx * t ** 3;
        if (time < at) lo = t; else hi = t;
      }
      const t = (lo + hi) / 2, u = 1 - t;
      return y * u ** 3 + 3 * points[i + 1]! * u * u * t + 3 * points[i + 3]! * u * t * t + ny * t ** 3;
    }
    x = nx;
    y = ny;
    i = end + 2;
  }
  return y;
}

interface Timeline {
  activeGesture: ActivityGestureEvent | null;
  lipSync: ActivityLipSyncPayload | null;
  lipSyncLocalStart: number;
  smoothedMouth: number;
  lastGestureId?: number;
}

/** 以伺服器事件年齡對準瀏覽器單調時鐘。同一事件的字幕更新不得重播。 */
export function syncTimeline(state: Timeline, gesture: ActivityGestureEvent | null, audio: ActivityLipSyncPayload | null,
  serverNow: number, localNow: number, snapshot: boolean) {
  if (!gesture) {
    state.activeGesture = null;
    state.lastGestureId = undefined;
  } else if (snapshot || state.lastGestureId !== gesture.id) {
    state.lastGestureId = gesture.id;
    state.activeGesture = { ...gesture, startedAt: localNow - Math.max(0, serverNow - gesture.startedAt) };
  }
  if (!audio) {
    state.lipSync = null;
    state.smoothedMouth = 0;
  } else if (audio.values.length && (snapshot || state.lipSync?.id !== audio.id)) {
    state.lipSync = audio;
    state.lipSyncLocalStart = localNow - Math.max(0, serverNow - audio.startedAt);
  }
}

/**
 * 此刻該顯示哪一句歌詞與下一句預告，透明度 0 到 1。lines 依 t 遞增，ms 與 t 同一原點。
 * 有 d 就用它當顯示長度；只有開始時間時依字數估一句唱多久。之後超過 2 秒的空檔才淡出；
 * 空字串的行視為「這句到此為止」。fade 為 0 表示直接切換。
 */
export function lyricView(lines: { t: number; text: string; d?: number }[], ms: number, fade = 200) {
  const LEAD = 2000;
  const view = { now: "", next: "", nowAlpha: 0, nextAlpha: 0 };
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.t <= ms) lo = mid + 1; else hi = mid;
  }
  const i = lo - 1;
  let j = lo;
  while (j < lines.length && !lines[j]!.text) j++;
  const coming = lines[j];
  const ramp = (from: number, to: number) => !fade ? 1 : Math.min(1, Math.max(0, Math.min(ms - from, to - ms) / fade));
  const line = lines[i];
  if (line?.text) {
    const boundary = lines[i + 1]?.t ?? Infinity;
    const hold = line.d ?? Math.min(10000, Math.max(5000, 2000 + 400 * line.text.length));
    const joined = Number.isFinite(boundary) && boundary - line.t <= hold + LEAD;
    const end = joined ? boundary : line.t + hold;
    if (ms < end) {
      view.now = line.text;
      view.nowAlpha = ramp(line.t, end);
      if (joined && j === i + 1 && coming) {
        view.next = coming.text;
        view.nextAlpha = ramp(line.t, end);
      }
      return view;
    }
  }
  if (coming && coming.t - ms <= LEAD) {
    view.next = coming.text;
    view.nextAlpha = ramp(coming.t - LEAD, coming.t);
  }
  return view;
}

/**
 * Spotify 式多行滾動歌詞：回傳過濾空行後的歌詞序列與目前聚焦索引（-1 代表尚未開唱或間奏中）。
 * 空字串行只用來標示前一句結束，不會佔據滾動列；ms 與 t 同一原點。
 */
export function lyricReel(lines: { t: number; text: string; d?: number }[], ms: number) {
  const texts: string[] = [];
  const starts: number[] = [];
  let active = -1;
  let nextIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const entry = lines[i]!;
    if (!entry.text) continue;
    const pos = texts.length;
    texts.push(entry.text);
    starts.push(entry.t);
    if (entry.t <= ms) active = pos;
    else if (nextIdx < 0) nextIdx = pos;
  }
  return { texts, active: active >= 0 ? active : 0, singing: active >= 0, nextIdx, starts };
}

/** 滾動軌位移：讓聚焦列（頂端在軌內 rowTop 處）停在距裁切框頂端 anchor 的固定位置。 */
export function lyricTrackOffset(anchor: number, rowTop: number) {
  return anchor - rowTop;
}

// 只嵌入不依賴模組閉包的純函式，模型資料一律由驗證後的 JSON 回應提供。
// 以 tsx 執行時，函式內具名的箭頭函式會被包上 __name 輔助函式，頁面沒有它，故補一個原樣回傳的版本。
export function avatarScript() {
  return "const __name = fn => fn;\n" + [bindRig, applyPose, computeGesturePose, mixPose, sampleCurve, syncTimeline, buildPhrases, sampleCue,
    cheerPose, bowWeight, bowPose, stageTarget, easeStage, particleBudget, coverTone, allowCheer, curtainDue,
    chorusSections, chorusAge,    planScenes, sceneAt, stepHeld, heldSample, joyCheer, lyricView, lyricReel, lyricTrackOffset]
    .map(fn => "const " + fn.name + " = " + fn.toString() + ";").join("\n");
}
