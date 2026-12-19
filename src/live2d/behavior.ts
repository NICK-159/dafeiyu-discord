import { toTraditionalTaiwan } from "../core/traditional.js";
import type { Pose } from "./profile.js";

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
}

/** 純函式，兩種輸出共用。角度與位移轉成相對於中立點的比例，嘴型由音訊獨佔。 */
export function mixPose(input: FrameInput): Pose {
  const { time: t, mouth: mouthVal, state, side, offset, action, elapsed = 0 } = input;
  const drift = input.drift ?? { angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 };
  const gaze = input.gaze ?? { x: 0.19 * Math.sin(t * 0.83), y: 0.08 * Math.cos(t * 0.65) };
  const breathY = Math.sin(t * 1.65) * 0.65;
  const microX = Math.sin(t * 0.73) * 2.4 + Math.cos(t * 0.41) * 1.5;
  const microZ = Math.cos(t * 0.59) * 2.2;

  const isSpeaking = state === "speaking" || mouthVal > 0.02;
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


  if (input.singing) {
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
  };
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
