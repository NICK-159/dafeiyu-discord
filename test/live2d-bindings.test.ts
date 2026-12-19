import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { analyzeRig, applyPose, bindRig } from "../src/live2d/profile.js";

function group(Name: string, ...Ids: string[]) {
  return { Groups: [{ Target: "Parameter", Name, Ids }] };
}

function table(...ids: string[]) {
  return {
    ids, minimumValues: ids.map(() => 0), maximumValues: ids.map(() => 1), defaultValues: ids.map(() => 0),
  };
}

test("LipSync 指向物理輸出時，瀏覽器可獨立回退到 JawOpen 並套用增益", () => {
  const rig = analyzeRig(group("LipSync", "ParamMouthOpenY"), {}, {
    PhysicsSettings: [{ Input: [{ Source: { Id: "JawOpen" } }], Output: [{ Destination: { Id: "ParamMouthOpenY" } }] }],
  }, {});
  const written: Record<string, number> = {};
  // 使用和舞台相同的序列化方式，避免綁定時依賴 Node.js 模組閉包。
  const bind = runInNewContext("(" + bindRig.toString() + ")");
  const apply = runInNewContext("(" + applyPose.toString() + ")");
  apply(bind(JSON.parse(JSON.stringify(rig)), table("ParamMouthOpenY", "JawOpen")),
    { mouthOpen: 0.5 }, (id: string, value: number) => { written[id] = value; });
  assert.deepEqual(written, { JawOpen: 0.325 });
});

test("LipSync 僅在整組都不可用時回退，部分可用時保留所有有效的群組參數", () => {
  const rig = analyzeRig(group("LipSync", "Missing", "Fixed", "Upper", "Lower"), {}, {}, {});
  const model = table("Fixed", "ParamMouthOpenY", "JawOpen");
  model.maximumValues[0] = 0;
  assert.deepEqual(bindRig(rig, model).map(b => b.id), ["ParamMouthOpenY", "JawOpen"]);
  assert.deepEqual(bindRig(rig, table("ParamMouthOpenY", "JawOpen", "Upper", "Lower")).map(b => b.id),
    ["Upper", "Lower"]);
  const disabled = analyzeRig(group("LipSync", "Missing"), {}, {}, { parameters: { mouthOpen: false } });
  assert.deepEqual(bindRig(disabled, model), []);
});

test("EyeBlink 混用標準與自訂 ID 時，無論宣告順序都正確綁定左右眼", () => {
  for (const [left, right] of [["ParamEyeLOpen", "BlinkR"], ["BlinkL", "ParamEyeROpen"]] as const) {
    for (const ids of [[left, right], [right, left]]) {
      const rig = analyzeRig(group("EyeBlink", ...ids), {}, {}, {});
      const bound = bindRig(rig, table(right, left));
      assert.deepEqual(bound.map(b => [b.axis, b.id]), [["eyeOpenLeft", left], ["eyeOpenRight", right]]);
    }
  }
  const stale = analyzeRig(group("EyeBlink", "OldL", "OldR"), {}, {}, {});
  assert.deepEqual(bindRig(stale, table("ParamEyeLOpen", "ParamEyeROpen")).map(b => b.id),
    ["ParamEyeLOpen", "ParamEyeROpen"]);
});

test("後方控制軸的手動設定優先於自動綁定，其他軸改用下一個可用輸入", () => {
  const rig = analyzeRig({}, {}, {}, { parameters: { headPitch: { id: "AngleX", invert: true } } });
  const bound = bindRig(rig, table("AngleX", "ParamAngleX", "ParamAngleY"));
  assert.equal(bound.length, 2);
  assert.equal(bound.find(b => b.axis === "headYaw")?.id, "ParamAngleX");
  const pitch = bound.find(b => b.axis === "headPitch");
  assert.equal(pitch?.id, "AngleX");
  assert.equal(pitch?.invert, true);
  const duplicate = analyzeRig({}, {}, {}, { parameters: { headYaw: "X", headPitch: "X" } });
  assert.ok(duplicate.warnings.some(w => w.includes("重複")));
  assert.equal(bindRig(duplicate, table("X")).length, 1);
});
