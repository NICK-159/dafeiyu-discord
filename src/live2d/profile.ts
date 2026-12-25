/** 這裡只描述 Cubism 的控制輸入，姿態與行為不依賴模型 ID。 */
export const axes = [
  "headYaw", "headPitch", "headRoll", "bodyYaw", "bodyPitch", "bodyRoll",
  "gazeX", "gazeY", "eyeOpenLeft", "eyeOpenRight", "browLeft", "browRight",
  "mouthOpen", "smile", "breath",
  "mouthSpread", "mouthFunnel",
] as const;
export type Axis = (typeof axes)[number];
export type Pose = Record<Axis, number>;
export interface Binding {
  ids: string[];
  gain: number;
  invert?: boolean;
  /** 群組同時使用所有可用參數，整組都不可用時才嘗試後續規則。 */
  all?: boolean;
}
export interface Rig {
  bindings: Partial<Record<Axis, Binding[]>>;
  outputs: string[];
  camera: { scale: number; offsetY: number };
}
/** 唱歌編排的槽位，值為相對於模型根目錄的檔案。 */
export interface SingingSlots {
  chorus?: { enter: string; exit: string };
  interlude?: { enter: string; exit: string };
  cheer?: string[];
}
export interface ModelProfile extends Rig {
  version: 1;
  detected: string[];
  expressions: Record<string, string>;
  motions: Record<string, string>;
  singing?: SingingSlots;
  warnings: string[];
}

const defaults: Record<Axis, string[]> = {
  headYaw: ["AngleX", "ParamAngleX"], headPitch: ["AngleY", "ParamAngleY"],
  headRoll: ["AngleZ", "ParamAngleZ"], bodyYaw: ["PositionX", "ParamBodyAngleX"],
  bodyPitch: ["PositionY", "ParamBodyAngleY"], bodyRoll: ["PositionZ", "ParamBodyAngleZ"],
  gazeX: ["ParamEyeBallX"], gazeY: ["ParamEyeBallY"],
  eyeOpenLeft: ["ParamEyeLOpen"], eyeOpenRight: ["ParamEyeROpen"],
  browLeft: ["ParamBrowLY"], browRight: ["ParamBrowRY"],
  mouthOpen: ["ParamMouthOpenY"], smile: ["ParamMouthForm"], breath: ["ParamBreath"],
  // 只在唱母音時使用；嘴角的橫展與收圓主要靠 smile，這兩軸是有獨立嘴唇參數的模型才有的加強
  mouthSpread: ["MouthPuckerWiden"], mouthFunnel: ["MouthFunnel"],
};
/** 多數模型沒有的加強軸，缺少時不警告。 */
const optional: readonly Axis[] = ["mouthSpread", "mouthFunnel"];

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function records(value: unknown) {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
function ids(value: unknown) {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string" && !!s) : [];
}

export function analyzeRig(model: Record<string, unknown>, display: Record<string, unknown>,
  physics: Record<string, unknown>, settings: Record<string, unknown>): ModelProfile {
  const warnings: string[] = [];
  const detected = ids(records(display.Parameters).map(p => p.Id));
  const systems = records(physics.PhysicsSettings);
  const outputs = [...new Set(ids(systems.flatMap(s =>
    records(s.Output).map(o => isRecord(o.Destination) ? o.Destination.Id : null))))];
  const groups = records(model.Groups).filter(g => g.Target === "Parameter");
  const lip = ids(groups.find(g => g.Name === "LipSync")?.Ids);
  const eyes = [...new Set(ids(groups.find(g => g.Name === "EyeBlink")?.Ids))];
  // 只要有一側採用標準 ID，就能確定另一側的方向，無須假設群組順序。
  if (eyes.length === 2 && (eyes[1] === "ParamEyeLOpen" || eyes[0] === "ParamEyeROpen")) eyes.reverse();
  const params = isRecord(settings.parameters) ? settings.parameters : {};
  if (eyes.length === 2 && !eyes.includes("ParamEyeLOpen") && !eyes.includes("ParamEyeROpen")
      && !params.eyeOpenLeft && !params.eyeOpenRight) warnings.push("已採用眨眼群組順序，請確認左右眼方向");
  const bindings: Rig["bindings"] = {};
  // 先保留所有明確指定的輸入，避免排在前面的自動軸搶走後面軸的手動設定。
  const reserved = new Set(outputs);
  for (const axis of axes) {
    const custom = params[axis];
    if (custom === undefined || custom === false) continue;
    const rules: Binding[] = [];
    for (const raw of Array.isArray(custom) ? custom : [custom]) {
      const rule = typeof raw === "string" ? { id: raw } : raw;
      if (!isRecord(rule) || typeof rule.id !== "string" || !rule.id || reserved.has(rule.id)
          || (rule.gain !== undefined && (typeof rule.gain !== "number" || !Number.isFinite(rule.gain)
          || rule.gain < 0 || rule.gain > 4))) {
        warnings.push(axis + " 自訂映射無效、重複或由物理控制，已略過");
        continue;
      }
      reserved.add(rule.id);
      rules.push({ ids: [rule.id], gain: Number(rule.gain ?? 1), invert: rule.invert === true });
    }
    bindings[axis] = rules;
  }
  for (const axis of axes) {
    if (params[axis] === false) continue;
    if (params[axis] === undefined) {
      const eye = axis === "eyeOpenLeft" ? 0 : axis === "eyeOpenRight" ? 1 : -1;
      const names = eyes.length === 2 && eye >= 0 ? [eyes[eye]!, ...defaults[axis]] : defaults[axis];
      const rules: Binding[] = [{ ids: names.filter(id => !reserved.has(id)), gain: 1 }];
      if (axis === "mouthOpen") {
        // 群組列出的 ID 可能已停用或僅供物理輸出，實際可用性要等載入 .moc3 才知道。
        if (lip.length) rules.unshift({ ids: lip.filter(id => !reserved.has(id)), gain: 1, all: true });
        if (!reserved.has("JawOpen")) rules.push({ ids: ["JawOpen"], gain: 0.65 });
      }
      bindings[axis] = rules;
    }
    if (detected.length && !(params[axis] === undefined && optional.includes(axis)) && !bindings[axis]?.some(b => b.ids.some(id => detected.includes(id)))) {
      warnings.push(axis + " 未在顯示資訊中找到，需預覽確認");
    }
  }
  if (!detected.length) warnings.push("缺少參數清單，將於載入時依實際模型綁定");
  for (const key of Object.keys(params)) {
    if (!axes.some(a => a === key)) warnings.push("有無法辨識的控制軸");
  }
  const cam = isRecord(settings.camera) ? settings.camera : {};
  const camera = {
    scale: typeof cam.scale === "number" ? Math.min(3, Math.max(0.2, cam.scale)) : 1,
    offsetY: typeof cam.offsetY === "number" ? Math.min(1, Math.max(-1, cam.offsetY)) : 0,
  };
  return { version: 1, bindings, camera, outputs, detected, warnings, expressions: {}, motions: {} };
}

interface ParameterTable {
  ids: ArrayLike<string>;
  minimumValues: ArrayLike<number>;
  maximumValues: ArrayLike<number>;
  defaultValues: ArrayLike<number>;
}

/** 同一份程式會嵌入網頁。只在模型載入時查表，絕不建立不存在的虛擬參數。 */
export function bindRig(rig: Rig, table: ParameterTable) {
  const index = new Map(Array.from(table.ids, (id, i) => [id, i] as const));
  const reserved = new Set(rig.outputs);
  const bindings: { axis: Axis; id: string; min: number; max: number; neutral: number;
    gain: number; invert: boolean; unit: boolean }[] = [];
  for (const [name, rules] of Object.entries(rig.bindings)) {
    const axis = name as Axis;
    const unit = ["breath", "eyeOpenLeft", "eyeOpenRight", "mouthOpen", "mouthFunnel"].includes(axis);
    for (const rule of rules) {
      const before = bindings.length;
      for (const id of rule.ids) {
        const i = index.get(id);
        if (i === undefined || reserved.has(id)) continue;
        const min = table.minimumValues[i]!, max = table.maximumValues[i]!, neutral = table.defaultValues[i]!;
        if (![min, max, neutral].every(Number.isFinite) || max <= min) continue;
        bindings.push({ axis, id, min, max, neutral, gain: rule.gain, invert: !!rule.invert, unit });
        reserved.add(id);
        if (!rule.all) break;
      }
      if (rule.all && bindings.length > before) break;
    }
  }
  return bindings;
}

export function applyPose(bindings: ReturnType<typeof bindRig>, pose: Pose, write: (id: string, value: number) => void) {
  for (const b of bindings) {
    const v = Math.min(1, Math.max(b.unit ? 0 : -1, pose[b.axis] * b.gain));
    const t = b.invert ? (b.unit ? 1 - v : -v) : v;
    const value = b.unit ? b.min + t * (b.max - b.min)
      : b.neutral + t * (t < 0 ? b.neutral - b.min : b.max - b.neutral);
    write(b.id, Math.max(b.min, Math.min(b.max, value)));
  }
}
