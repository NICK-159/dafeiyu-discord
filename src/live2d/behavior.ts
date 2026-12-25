import { toTraditionalTaiwan } from "../core/traditional.js";
import type { Pose } from "./profile.js";
import type { SingingCue } from "./performance.js";

export type VtsActivityState = "idle" | "listening" | "thinking" | "speaking";

export const BUILTIN_VTS_GESTURES = [
  "點頭",
  "搖頭",
  "歪頭",
  "湊近",
  "嚇一跳",
  "害羞",
] as const;

export type VtsGestureName = (typeof BUILTIN_VTS_GESTURES)[number];

const GESTURE_ALIASES: Record<string, VtsGestureName> = {
  點頭: "點頭",
  nod: "點頭",
  搖頭: "搖頭",
  shake: "搖頭",
  歪頭: "歪頭",
  tilt: "歪頭",
  湊近: "湊近",
  lean_in: "湊近",
  leanin: "湊近",
  嚇一跳: "嚇一跳",
  驚訝: "嚇一跳",
  surprised: "嚇一跳",
  jump: "嚇一跳",
  害羞: "害羞",
  shy: "害羞",
};

export interface GesturePoseOffset {
  angleX: number;
  angleY: number;
  angleZ: number;
  posX: number;
  posY: number;
  posZ: number;
  eyeX: number;
  eyeY: number;
  brows: number;
  eyeOpenBoost: number;
}

/** 將使用者或模型輸出名稱解析為內建的通用真人肢體動作（支援繁簡與英文別名）。 */
export function resolveBuiltinGesture(raw: string): VtsGestureName | null {
  const norm = toTraditionalTaiwan(raw).trim().toLowerCase();
  return Object.hasOwn(GESTURE_ALIASES, norm) ? GESTURE_ALIASES[norm]! : null;
}

/** 計算內建肢體動作在指定秒數下的平滑姿勢偏移；超過動作時長後回傳 null。 */
export function computeGesturePose(
  gesture: VtsGestureName,
  elapsedSec: number,
  side: 1 | -1 = 1,
): GesturePoseOffset | null {
  const zero: GesturePoseOffset = {
    angleX: 0,
    angleY: 0,
    angleZ: 0,
    posX: 0,
    posY: 0,
    posZ: 0,
    eyeX: 0,
    eyeY: 0,
    brows: 0,
    eyeOpenBoost: 0,
  };
  if (elapsedSec < 0) return zero;

  switch (gesture) {
    case "點頭": {
      const dur = 1.1;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = Math.sin(p * Math.PI);
      const wave = -Math.sin(p * Math.PI * 4); // 兩次自然點頭
      return {
        ...zero,
        angleY: wave * 13 * env,
        posY: wave * 0.9 * env,
        brows: 0.12 * env,
      };
    }
    case "搖頭": {
      const dur = 1.2;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = Math.sin(p * Math.PI);
      const wave = Math.sin(p * Math.PI * 4) * side;
      return {
        ...zero,
        angleX: wave * 20 * env,
        angleZ: -wave * 6 * env,
        posX: wave * 0.8 * env,
      };
    }
    case "歪頭": {
      const dur = 2.1;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = p < 0.2 ? p / 0.2 : p > 0.78 ? (1 - p) / 0.22 : 1;
      const ease = env * env * (3 - 2 * env);
      return {
        ...zero,
        angleZ: 18 * side * ease,
        angleY: 5 * ease,
        angleX: -5 * side * ease,
        posX: 1.2 * side * ease,
        eyeX: -0.22 * side * ease,
        brows: 0.2 * ease,
      };
    }
    case "湊近": {
      const dur = 2.0;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = p < 0.22 ? p / 0.22 : p > 0.78 ? (1 - p) / 0.22 : 1;
      const ease = env * env * (3 - 2 * env);
      return {
        ...zero,
        posZ: -4.2 * ease,
        posY: 0.9 * ease,
        angleY: 4 * ease,
        angleZ: -6 * side * ease,
        brows: 0.18 * ease,
      };
    }
    case "嚇一跳": {
      const dur = 1.05;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = Math.exp(-p * 3.4) * Math.sin(Math.min(1, p * 4.5) * Math.PI * 0.5);
      const bounce = Math.sin(p * Math.PI * 2.5);
      return {
        ...zero,
        posY: 2.3 * env * Math.max(-0.2, bounce),
        posZ: 2.8 * env,
        angleY: 11 * env,
        angleZ: 7 * side * env,
        brows: 0.42 * env,
        eyeOpenBoost: 0.3 * env,
      };
    }
    case "害羞": {
      const dur = 2.2;
      if (elapsedSec >= dur) return null;
      const p = elapsedSec / dur;
      const env = p < 0.2 ? p / 0.2 : p > 0.78 ? (1 - p) / 0.22 : 1;
      const ease = env * env * (3 - 2 * env);
      const sway = Math.sin(elapsedSec * 4.5) * 2.5;
      return {
        ...zero,
        angleX: -17 * side * ease + sway * ease,
        angleY: -9 * ease,
        angleZ: 11 * side * ease,
        posX: -1.1 * side * ease,
        eyeX: 0.72 * side * ease,
        eyeY: -0.22 * ease,
        brows: -0.1 * ease,
      };
    }
  }
}


/** 回應觀眾應援：看向 (x, y) 一眼、單眼眨眼並微笑，約 0.8 秒。疊加在既有姿態上，不動嘴型。
 * x、y 為舞台比例；side 是眨哪一側，連續應援時沿用舊值，眼皮才不會左右跳。 */
export function cheerPose(pose: Pose, x: number, y: number, side: number, elapsed: number): Pose {
  if (!(elapsed > 0 && elapsed < 0.8)) return pose;
  const ease = (v: number) => { const u = Math.min(1, Math.max(0, v)); return u * u * (3 - 2 * u); };
  const w = ease(elapsed / 0.16) * ease((0.8 - elapsed) / 0.26);
  const dx = Math.min(1, Math.max(-1, x * 2 - 1));
  const dy = Math.min(1, Math.max(-1, (0.4 - y) * 2));
  const out = { ...pose };
  out.headYaw += w * 0.3 * dx;
  out.headPitch += w * 0.18 * dy;
  out.gazeX += w * (dx * 0.8 - out.gazeX);
  out.gazeY += w * (dy * 0.6 - out.gazeY);
  out.smile += w * (1 - out.smile) * 0.8;
  const wink = 1 - ease((elapsed - 0.1) / 0.14) * ease((0.66 - elapsed) / 0.18);
  if (side >= 0) out.eyeOpenLeft *= wink;
  else out.eyeOpenRight *= wink;
  return out;
}

/** 謝幕鞠躬的程度，約 1.8 秒：俯身、停一下、回正。 */
export function bowWeight(elapsed: number): number {
  if (!(elapsed > 0 && elapsed < 1.8)) return 0;
  const ease = (v: number) => { const u = Math.min(1, Math.max(0, v)); return u * u * (3 - 2 * u); };
  return ease(elapsed / 0.55) * ease((1.8 - elapsed) / 0.6);
}

/** 以鞠躬姿態蓋過當下動作：低頭、前傾、閉眼微笑。 */
export function bowPose(pose: Pose, elapsed: number): Pose {
  const w = bowWeight(elapsed);
  if (!w) return pose;
  const out = { ...pose };
  const toward = (key: keyof Pose, value: number) => { out[key] += w * (value - out[key]); };
  toward("headYaw", 0);
  toward("headRoll", 0);
  toward("headPitch", -0.65);
  toward("bodyYaw", 0);
  toward("bodyPitch", -0.45);
  toward("bodyRoll", -0.4);
  toward("gazeX", 0);
  toward("gazeY", -0.2);
  toward("smile", 0.9);
  // 眼睛比身體早閉上一些
  const shut = Math.min(1, w * 1.4);
  out.eyeOpenLeft *= 1 - shut;
  out.eyeOpenRight *= 1 - shut;
  return out;
}

export interface Behavior {
  duration: number;
  pose: Partial<Pose>;
  gesture?: VtsGestureName;
  mirror?: boolean;
}
export interface FrameInput {
  time: number;
  state: VtsActivityState;
  mouth: number;
  blink: number;
  side: 1 | -1;
  drift?: { angleX: number; angleY: number; angleZ: number; posX: number; posY: number };
  gaze?: { x: number; y: number };
  offset?: GesturePoseOffset | null;
  action?: Behavior;
  elapsed?: number;
  singing?: boolean;
  /** 唱歌時的表演提示。沒有時維持固定搖擺（VTS 與沒有人聲強度的歌）。 */
  cue?: SingingCue | null;
}

/** 純函式，兩種輸出共用。角度與位移轉成相對於中立點的比例，嘴型由音訊獨佔。 */
export function mixPose(input: FrameInput): Pose {
  const { time: t, mouth: mouthVal, state, side, offset, action, elapsed = 0 } = input;
  const drift = input.drift ?? { angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 };
  const gaze = input.gaze ?? { x: 0.19 * Math.sin(t * 0.83), y: 0.08 * Math.cos(t * 0.65) };
  const breathY = Math.sin(t * 1.65) * 0.65;
  const microX = Math.sin(t * 0.73) * 2.4 + Math.cos(t * 0.41) * 1.5;
  const microZ = Math.cos(t * 0.59) * 2.2;

  const cue = input.singing ? input.cue : null;
  // 有表演提示時由節拍與樂句主導，說話的搖頭晃腦會和律動打架
  const isSpeaking = !cue && (state === "speaking" || mouthVal > 0.02);
  let targetAngleX = drift.angleX + microX;
  let targetAngleY = drift.angleY + Math.sin(t * 0.52) * 2.0;
  let targetAngleZ = drift.angleZ + microZ;
  let targetPosX = drift.posX + Math.sin(t * 0.47) * 0.4;
  let targetPosY = drift.posY + breathY;
  let targetPosZ = Math.sin(t * 0.38) * 0.45;
  const neutralBrows = 0.5;
  let targetEyeX = gaze.x;
  let targetEyeY = gaze.y;
  let targetBrows = neutralBrows + Math.sin(t * 0.5) * 0.04;

  if (isSpeaking) {
    // 說話時眼神回到看著對方，並跟著語音音量與節奏自然點頭擺動
    const cadence = Math.sin(t * 3.1);
    const sway = Math.sin(t * 1.7);
    targetAngleX = sway * 10.5 + Math.cos(t * 0.85) * 3.5;
    targetAngleY = -mouthVal * 7.5 + cadence * 3.5 + 1.5;
    targetAngleZ = Math.cos(t * 1.9) * 8.5;
    targetPosX = sway * 1.0;
    targetPosY = breathY * 0.6 + mouthVal * 0.65;
    targetPosZ = -1.3; // 講話時微微湊近顯得投入
    targetEyeX = Math.sin(t * 0.9) * 0.12;
    targetEyeY = Math.cos(t * 0.7) * 0.08;
    targetBrows = 0.54 + mouthVal * 0.24;
  } else if (state === "listening") {
    // 正在聽對方講話：專注看著鏡頭、微微湊近並輕輕跟著晃動傾聽
    targetAngleX = Math.sin(t * 0.85) * 4.5;
    targetAngleY = 2.0 + Math.sin(t * 1.6) * 2.5;
    targetAngleZ = 4.5 * Math.sin(t * 0.65);
    targetPosX = Math.sin(t * 0.5) * 0.5;
    targetPosY = 0.25 + breathY * 0.55;
    targetPosZ = -0.9;
    targetEyeX = Math.sin(t * 0.6) * 0.08;
    targetEyeY = 0.04;
    targetBrows = 0.58;
  } else if (state === "thinking") {
    // 思考時微微歪頭、眼神往斜上方瞄
    targetAngleX = 8 * side + Math.sin(t * 0.7) * 2.5;
    targetAngleY = 6.5 + Math.sin(t * 0.9) * 1.5;
    targetAngleZ = 13.5 * side + Math.cos(t * 0.8) * 2.0;
    targetPosX = 0.8 * side;
    targetPosY = 0.4 + breathY * 0.5;
    targetPosZ = 0.5;
    targetEyeX = 0.62 * side;
    targetEyeY = 0.52;
    targetBrows = 0.65;
  }


  let eyeScale = 1;
  let smileAdd = 0;
  let breathLift = 0;
  if (cue) {
    const unit = (v: number) => Math.min(1, Math.max(0, v));
    const ease = (v: number) => { const x = unit(v); return x * x * (3 - 2 * x); };
    const limit = (v: number, max: number) => Math.min(max, Math.max(-max, v));
    // 樂句包絡。buildPhrases 保證句長至少 300 ms、句距至少 350 ms，以下各段才會首尾相接不跳動。
    const lead = ease(1 - cue.phraseIn / 350);
    const tail = ease(1 - cue.phraseOut / 350);
    const kick = cue.inPhrase ? ease(1 - cue.phraseAge / 300) : lead; // 吸氣：句前升起，開口後放掉
    const lean = cue.inPhrase ? ease(cue.phraseAge / 300) : tail;
    const voice = cue.inPhrase ? 1 : Math.max(lead, tail);
    const rest = ease((Math.min(cue.phraseIn, cue.phraseOut) - 1800) / 1200);
    const blinkOut = !cue.inPhrase && cue.phraseOut < 220 ? Math.sin(cue.phraseOut / 220 * Math.PI) : 0;
    // 聆聽與思考的姿勢優先，律動只輕輕疊上
    const scale = state === "listening" || state === "thinking" ? 0.45 : 1;
    const energy = unit(cue.energy);
    const drive = (0.3 + 1.1 * energy) * (1 - 0.5 * rest) * scale;

    const swing = (x: number) => { const c = Math.cos(x * Math.PI); return c * (1.5 - 0.5 * c * c); }; // 在兩端稍作停留
    // 依序為身體起伏、點頭、頭側傾、轉頭、身體左右、身體前後、空檔張望方向
    const groove = (bp: number, hard: boolean) => {
      const dip = (x: number) => {
        const u = x - Math.floor(x);
        if (!hard) return 0.35 * Math.cos(u * Math.PI * 2);
        return (u < 0.55 ? (1 - u / 0.55) ** 3 : ((u - 0.55) / 0.45) ** 2) - 0.29; // 拍點最低，快速彈起後加速落下
      };
      const accent = 1 + 0.22 * Math.cos(bp * Math.PI); // 偶數拍較重，連續變化避免拍點跳動
      return [-dip(bp) * accent * 1.05, -dip(bp - 0.1) * 4, swing(bp - 0.22) * 6.5, swing(bp / 2 - 0.15) * 5,
        swing(bp) * 0.85, swing(bp - 0.5) * 0.35, swing(bp / 3)];
    };
    // 沒有拍點時以時間驅動圓滑的起伏；拍點頭尾外推的幾拍在兩者間漸變
    const beat = cue.beat;
    const lock = beat ? unit(beat.strength) : 0;
    const free = groove(t * 1.55, false);
    let locked = free;
    if (beat && lock > 0) {
      const bp = beat.index + beat.phase;
      const half = unit(beat.half);
      const whole = half < 1 ? groove(bp, true) : free;
      const slow = half > 0 ? groove(bp / 2, true) : whole; // 快歌以兩拍當一拍，避免每拍起伏像在抖
      locked = whole.map((v, i) => v + (slow[i]! - v) * half);
    }
    const [bounce, nod, roll, turn, shift, depth, look] = free.map((v, i) => v + (locked[i]! - v) * lock) as
      [number, number, number, number, number, number, number];
    const tone = cue.tone * scale;
    const high = Math.max(0, tone), low = Math.max(0, -tone);
    const sustain = cue.sustain * scale;

    targetPosY += bounce * drive + kick * 0.45 - breathY * 0.5; // 呼吸起伏減半，免得蓋過律動
    targetAngleY += nod * drive * (1 + rest) + high * 5 - low * 3.5 + sustain * 4 + kick * 3 + mouthVal * 2 * voice;
    targetAngleZ += roll * drive + Math.sin(t * 34) * 0.9 * sustain;
    targetAngleX += turn * drive + look * 7 * rest * scale; // 空檔時每三拍換邊張望
    targetPosX += shift * drive;
    targetPosZ += depth * drive + kick * 0.5 - lean * (0.6 + 0.5 * energy) * scale;
    if (scale === 1) {
      targetEyeX *= 1 - 0.85 * voice;
      targetEyeY *= 1 - 0.85 * voice;
      targetEyeX += (look * 0.45 - targetEyeX) * rest;
    }
    targetBrows += high * 0.15 - low * 0.07 + (mouthVal * 0.1 + energy * 0.04) * voice;
    eyeScale = (1 - 0.2 * high) * (1 - 0.78 * sustain) * (1 - 0.92 * blinkOut);
    smileAdd = high * 0.16 + energy * 0.1 * voice + sustain * 0.08 - rest * 0.06;
    breathLift = kick;

    targetAngleX = limit(targetAngleX, 22);
    targetAngleY = limit(targetAngleY, 20);
    targetAngleZ = limit(targetAngleZ, 20);
    targetPosX = limit(targetPosX, 3);
    targetPosY = limit(targetPosY, 3);
    targetPosZ = limit(targetPosZ, 3);
    targetEyeX = limit(targetEyeX, 1);
    targetEyeY = limit(targetEyeY, 1);
    targetBrows = unit(targetBrows);
  } else if (input.singing) {
    targetAngleZ += Math.sin(t * 3.6) * 5;
    targetAngleY += mouthVal * 8;
    targetPosX += Math.sin(t * 3.6) * 0.7;
  }
  const blink = input.blink > 0 ? Math.min(1, input.blink + (offset?.eyeOpenBoost ?? 0)) : 0;
  const brows = (targetBrows - 0.5 + (offset?.brows ?? 0)) * 2;
  const pose: Pose = {
    headYaw: (targetAngleX + (offset?.angleX ?? 0)) / 30,
    headPitch: (targetAngleY + (offset?.angleY ?? 0)) / 30,
    headRoll: (targetAngleZ + (offset?.angleZ ?? 0)) / 30,
    bodyYaw: (targetPosX + (offset?.posX ?? 0)) / 6,
    bodyPitch: (targetPosY + (offset?.posY ?? 0)) / 6,
    bodyRoll: (targetPosZ + (offset?.posZ ?? 0)) / 6,
    gazeX: targetEyeX + (offset?.eyeX ?? 0), gazeY: targetEyeY + (offset?.eyeY ?? 0),
    eyeOpenLeft: blink, eyeOpenRight: blink, browLeft: brows, browRight: brows,
    smile: 0.3 + mouthVal * 0.4, breath: 0.5 + 0.5 * Math.sin(t * 1.65), mouthOpen: mouthVal,
    mouthSpread: 0, mouthFunnel: 0,
  };
  if (cue) {
    pose.eyeOpenLeft = pose.eyeOpenRight = blink * eyeScale;
    pose.smile = Math.min(1, Math.max(0, pose.smile + smileAdd));
    pose.breath += (1 - pose.breath) * breathLift;
  }
  const shape = cue?.shape;
  if (shape) {
    const unit = (v: number) => Math.min(1, Math.max(0, v));
    // 嘴快閉上時退回原本的嘴型，才不會閉著嘴噘來噘去
    const u = unit((mouthVal - 0.02) / 0.13);
    const weight = u * u * (3 - 2 * u);
    const spread = Math.min(1, Math.max(-1, shape.spread));
    // 嘴角形狀併在 smile 裡，只有 ParamMouthForm 的模型也能唱出母音。先收掉一些音量帶出的笑，橫展才看得出差別
    const base = pose.smile - weight * mouthVal * 0.3;
    pose.smile = base + weight * Math.abs(spread) * ((spread > 0 ? 1 : -0.9) - base);
    pose.mouthSpread = weight * spread || 0;
    pose.mouthFunnel = weight * Math.max(0, -spread);
    pose.mouthOpen = unit(mouthVal * (1 + weight * (unit(shape.open) - 0.5) * 0.7));
  }
  if (action && elapsed >= 0 && elapsed < action.duration) {
    const edge = Math.min(1, elapsed / 0.22, (action.duration - elapsed) / 0.32);
    const weight = edge * edge * (3 - 2 * edge);
    for (const key of Object.keys(action.pose) as (keyof Pose)[]) {
      if (key === "mouthOpen") continue;
      const mirror = action.mirror && ["headYaw", "headRoll", "gazeX", "bodyYaw"].includes(key);
      pose[key] += weight * action.pose[key]! * (mirror ? side : 1);
    }
  }
  return pose;
}
