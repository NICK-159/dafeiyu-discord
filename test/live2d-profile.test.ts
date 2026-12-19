import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { loadActivityModelCatalog } from "../src/activity/model-catalog.js";
import { ActivityStageHub, type ActivityStageMessage } from "../src/activity/stage-hub.js";
import { ActivityServer } from "../src/activity/activity-server.js";
import { avatarScript, sampleCurve, syncTimeline } from "../src/activity/avatar-runtime.js";
import { mixPose } from "../src/live2d/behavior.js";
import { buildActions, actionPrompt } from "../src/live2d/actions.js";
import { bindRig, applyPose } from "../src/live2d/profile.js";
import { attachVocalEnvelope, vocalAt } from "../src/voice/vocal-envelope.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "avatar-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, "cache");
  const dir = path.join(root, "nested", "pack", "main");
  const save = (file: string, obj: unknown) => {
    const name = path.join(dir, file);
    mkdirSync(path.dirname(name), { recursive: true });
    writeFileSync(name, JSON.stringify(obj));
    return name;
  };
  const entry = save("actor.model3.json", {
    FileReferences: { DisplayInfo: "rig.cdi3.json", Physics: "rig.physics3.json", Moc: "actor.moc3" },
  });
  save("actor.moc3", "dummy");
  save("rig.physics3.json", { PhysicsSettings: [] });
  save("rig.cdi3.json", { Parameters: [{ Id: "ParamAngleX" }, { Id: "ParamMouthOpenY" }] });
  save("face/sub/smile.exp3.json", { Parameters: [] });
  save("moves/wave.motion3.json", { Meta: { Duration: 1 }, Curves: [] });
  return { root, cache, dir, entry, save };
}
function table(...ids: string[]) {
  return { ids, minimumValues: ids.map(() => -10), maximumValues: ids.map(() => 20),
    defaultValues: ids.map(() => 2) };
}

test("匯入標準模型：從上層與入口載入相同資源，快取重用、變更失效及排除隔離", t => {
  const { root, entry, save, cache } = fixture(t);
  const first = loadActivityModelCatalog(root, [], cache)!;
  assert.ok(first && !first.cacheHit);
  assert.equal(first.expressions.length, 1);
  assert.equal(first.motions.length, 1);
  assert.equal(loadActivityModelCatalog(entry, [], cache)?.cacheHit, true);
  const bindings = bindRig(first.profile, table("ParamAngleX", "ParamMouthOpenY"));
  assert.deepEqual(bindings.map(b => b.axis), ["headYaw", "mouthOpen"]);
  save("dafeiyu.model.json", { version: 1, expressions: { 開心: "smile.exp3.json" }, motions: { 打招呼: "wave.motion3.json" } });
  const changed = loadActivityModelCatalog(root, [], cache)!;
  assert.ok(!changed.cacheHit);
  assert.equal(changed.resolveExpression("開心")?.file, "face/sub/smile.exp3.json");
  assert.equal(changed.profile.motions["打招呼"], "moves/wave.motion3.json");
  const filtered = loadActivityModelCatalog(root, ["smile", "wave"], cache)!;
  assert.equal(filtered.resolveExpression("開心"), null);
  assert.equal(filtered.profile.motions["打招呼"], undefined);
  for (const f of readdirSync(cache)) writeFileSync(path.join(cache, f), "{");
  assert.equal(loadActivityModelCatalog(root, [], cache)?.cacheHit, false);
  save("another/other.model3.json", {});
  save("another/other.exp3.json", {});
  assert.equal(loadActivityModelCatalog(root), null);
  assert.equal(loadActivityModelCatalog(entry)?.expressions.length, 1);
});

test("物理驅動模型：僅綁定有效輸入，保護物理輸出與雙嘴型，沒有參數就略過", t => {
  const { root, save } = fixture(t);
  save("rig.physics3.json", { PhysicsSettings: [{ Input: [{ Source: { Id: "AngleX" } }],
    Output: [{ Destination: { Id: "ParamAngleX" } }, { Destination: { Id: "ParamBrowRY" } }] }] });
  const model = loadActivityModelCatalog(root)!;
  const ids = table("ParamAngleX", "AngleX", "JawOpen", "ParamMouthOpenY", "ParamBrowRY");
  const bindings = bindRig(model.profile, ids);
  assert.deepEqual(bindings.map(b => b.id), ["AngleX", "ParamMouthOpenY", "JawOpen"]);
  assert.equal(bindRig(model.profile, table("unrelated")).length, 0);
  save("dafeiyu.model.json", { version: 1, parameters: { headYaw: "ParamAngleX", mouthOpen: false } });
  const disabled = loadActivityModelCatalog(root)!;
  assert.deepEqual(bindRig(disabled.profile, ids), []);
  assert.ok(disabled.profile.warnings.some(w => w.includes("物理")));
});

test("自訂模型：沒有標準名稱仍可由群組及本機設定控制，反向、增益與非對稱範圍", t => {
  const { root, save } = fixture(t);
  save("actor.model3.json", { Groups: [{ Name: "LipSync", Target: "Parameter", Ids: ["Lips", "Chin"] }] });
  save("dafeiyu.model.json", { version: 1, parameters: { headYaw: { id: "Turn", gain: 0.5, invert: true } },
    camera: { scale: 1.3, offsetY: -0.1 } });
  const model = loadActivityModelCatalog(root)!;
  const bindings = bindRig(model.profile, table("Turn", "Lips", "Chin", "JawOpen"));
  const pose = mixPose({ state: "thinking", time: 0, blink: 1, mouth: 0.5, side: 1 });
  const written: Record<string, number> = {};
  applyPose(bindings, { ...pose, headYaw: 1 }, (id, value) => { written[id] = value; });
  assert.deepEqual(written, { Turn: -4, Lips: 5, Chin: 5 });
  assert.deepEqual(model.profile.camera, { scale: 1.3, offsetY: -0.1 });
});

test("同一行為在兩個模型分別播放對應資源或回退姿態，指令及嘴型互不污染", t => {
  const { root, save } = fixture(t);
  const before = loadActivityModelCatalog(root)!;
  save("dafeiyu.model.json", { version: 1, expressions: { 歡迎: "smile.exp3.json" }, motions: { 歡迎: "wave.motion3.json" } });
  const after = loadActivityModelCatalog(root)!;
  const actions = buildActions({ actions: { 歡迎: { duration: 2, mirror: true, gesture: "點頭",
    pose: { headRoll: 0.5, mouthOpen: 1, unknown: 2 } } } });
  assert.match(actionPrompt(actions), /歡迎/);
  assert.doesNotMatch(actionPrompt(actions), /smile|wave/);
  for (const model of [before, after]) {
    const hub = new ActivityStageHub({ modelCatalog: model, actions, expressionAutoResetMs: 0 });
    hub.applyDirectives("room", ["歡迎"]);
    const snap = hub.getSnapshot("room");
    const gesture = snap.activeGesture!;
    assert.equal(gesture.action.gesture, "點頭");
    assert.equal(gesture.motion, model === after ? "moves/wave.motion3.json" : undefined);
    assert.equal(snap.activeExpressionFiles.length, model === after ? 1 : 0);
    const input = { time: 0, state: "idle", side: -1, blink: 1, mouth: 0.12 } as const;
    const baseline = mixPose(input);
    const active = mixPose({ ...input, action: gesture.action, elapsed: 1 });
    assert.equal(active.headRoll, baseline.headRoll - 0.5);
    assert.equal(active.mouthOpen, 0.12);
    assert.deepEqual(mixPose({ ...input, action: gesture.action, elapsed: 2 }), baseline);
    hub.dispose();
  }
});

test("90 秒嘴型不截斷，字幕只送參照，重連按時間定位，停止時清除", () => {
  let now = 50000;
  const hub = new ActivityStageHub({ now: () => now, expressionAutoResetMs: 0 });
  const events: ActivityStageMessage[] = [];
  hub.setGuildChannel("a", "room");
  hub.subscribe("a", m => events.push(m), "room");
  hub.startLipSync("a", Buffer.alloc(192000 * 90, 30));
  hub.applyDirectives("a", ["點頭"]);
  const room = hub.getSnapshot("a");
  assert.equal(room.lipSync?.values.length, 1800);
  assert.ok(room.lipSync!.values[1799]! > 0);
  const state = { activeGesture: room.activeGesture, lipSync: room.lipSync, lipSyncLocalStart: 10, smoothedMouth: 0.5 };
  syncTimeline(state, room.activeGesture, room.lipSync, now, 10, true);
  now += 4000;
  hub.updateVoiceOverlay("a", "room", { state: "speaking", replyText: "字幕" });
  const msg = events.at(-1)!;
  assert.ok(msg.type === "stage_update");
  assert.deepEqual(msg.room.lipSync?.values, []);
  syncTimeline(state, msg.room.activeGesture, msg.room.lipSync, now, 4010, false);
  assert.equal(state.lipSyncLocalStart, 10);
  assert.equal(state.activeGesture?.startedAt, 10);
  state.activeGesture = null;
  syncTimeline(state, msg.room.activeGesture, msg.room.lipSync, now, 4050, false);
  assert.equal(state.activeGesture, null);
  assert.equal(state.lipSync?.values.length, 1800);
  now += 61000;
  hub.subscribe("a", m => events.push(m), "room");
  const late = events.at(-1)!;
  assert.ok(late.type === "snapshot");
  syncTimeline(state, late.room.activeGesture, late.room.lipSync, now, 100, true);
  assert.equal(state.lipSyncLocalStart, 100 - 65000);
  assert.equal(state.activeGesture?.startedAt, 100 - 65000);
  syncTimeline(state, null, null, now, 100, false);
  assert.equal(state.smoothedMouth, 0);
  assert.equal(state.lipSync, null);
  hub.dispose();
});

test("純人聲強度優先於混音，跳轉到間奏時閉嘴，損壞資料回退", () => {
  const pcm = Buffer.alloc(19200, 99);
  assert.equal(attachVocalEnvelope(pcm, Buffer.alloc(4)), false);
  assert.equal(attachVocalEnvelope(pcm, Buffer.alloc(8, 255)), false);
  const bytes = Buffer.alloc(8);
  bytes.writeFloatLE(0.3, 0);
  assert.ok(attachVocalEnvelope(pcm, bytes));
  const hub = new ActivityStageHub();
  hub.startLipSync("a", pcm, vocalAt(pcm, 0));
  assert.deepEqual(hub.getSnapshot("a").lipSync!.values, [1, 0]);
  hub.startLipSync("a", pcm.subarray(9600), vocalAt(pcm, 0.05));
  assert.deepEqual(hub.getSnapshot("a").lipSync!.values, [0]);
  hub.dispose();
});

test("前端嵌入的共用函式可獨立執行，曲線支援四種 Cubism 插值", () => {
  const api = runInNewContext(avatarScript() + "; ({computeGesturePose, mixPose, bindRig, sampleCurve})");
  assert.ok(api.computeGesturePose("點頭", 0.3));
  assert.equal(api.mixPose({ time: 0, state: "idle", blink: 1, mouth: 0.5, side: 1 }).mouthOpen, 0.5);
  assert.deepEqual(Array.from(api.bindRig({ bindings: {}, outputs: [] }, table("X"))), []);
  assert.equal(api.sampleCurve([0, 0, 0, 1, 1], 0.5), 0.5);
  assert.ok(Math.abs(sampleCurve([0, 0, 1, 0.25, 0, 0.75, 1, 1, 1], 0.5)! - 0.5) < 0.001);
  assert.equal(sampleCurve([0, 0, 2, 1, 1], 0.5), 0);
  assert.equal(sampleCurve([0, 0, 3, 1, 1], 0.5), 1);
  assert.equal(sampleCurve([0, 0, 0], 0.5), undefined);
});

test("本機校正檔不會當作舞台資產公開", async t => {
  const { root, save } = fixture(t);
  save("dafeiyu.model.json", { version: 1 });
  const modelCatalog = loadActivityModelCatalog(root)!;
  const hub = new ActivityStageHub({ modelCatalog });
  const server = new ActivityServer({ host: "127.0.0.1", port: 0, fadeMs: 1000, clientId: "", clientSecret: "",
    allowDevPreview: true, modelCatalog, hub, authorizeMember: () => ({ allowed: false }), onLog() {} });
  await server.start();
  t.after(async () => { await server.stop(); hub.dispose(); });
  const auth = await fetch(server.url + "/api/activity/dev-auth", { method: "POST", body: "{}" });
  const { wsToken, model } = await auth.json();
  assert.ok(model.preview.length);
  assert.equal(model.revision, modelCatalog.revision);
  assert.match(model.revision, /^[0-9a-f]{64}$/);
  assert.ok(!model.rig.detected && !model.rootDir);
  const res = await fetch(server.url + "/assets/model/dafeiyu.model.json?token=" + encodeURIComponent(wsToken));
  assert.equal(res.status, 403);
});

test("沒有同名表情檔仍能疊加點頭與臉紅的姿態，重設時不影響其他房間", t => {
  const { root } = fixture(t);
  const hub = new ActivityStageHub({ modelCatalog: loadActivityModelCatalog(root), expressionAutoResetMs: 0 });
  hub.applyDirectives("one", ["點頭", "臉紅"]);
  hub.applyDirectives("two", ["點頭"]);
  assert.equal(hub.getSnapshot("one").activeGesture?.action.pose.gazeX, 0.4);
  assert.equal(hub.getSnapshot("two").activeGesture?.action.pose.gazeX, undefined);
  hub.applyDirectives("one", ["reset"]);
  assert.equal(hub.getSnapshot("one").activeGesture, null);
  assert.equal(hub.getSnapshot("two").activeGesture?.action.gesture, "點頭");
  hub.dispose();
});

test("自訂眨眼群組與重複檔名不需要新增程式分支，指定相對路徑可消除歧義", t => {
  const { root, save } = fixture(t);
  save("actor.model3.json", { Groups: [{ Name: "EyeBlink", Target: "Parameter", Ids: ["blinkL", "blinkR"] }] });
  save("face/other/smile.exp3.json", {});
  save("dafeiyu.model.json", { version: 1, expressions: { 開心: "smile.exp3.json", 得意: "face/other/smile.exp3.json" } });
  const catalog = loadActivityModelCatalog(root)!;
  assert.equal(catalog.resolveExpression("開心"), null);
  assert.equal(catalog.resolveExpression("smile"), null);
  assert.equal(catalog.resolveExpression("得意")?.file, "face/other/smile.exp3.json");
  assert.deepEqual(bindRig(catalog.profile, table("blinkR", "blinkL")).map(b => b.id), ["blinkL", "blinkR"]);
});

test("同目錄多模型依入口隔離原生資源、校正和快取，支援含百分號的檔名", t => {
  const { entry, cache, save } = fixture(t);
  const second = save("other 100%.model3.json", { FileReferences: {
    Moc: "other.moc3", Textures: ["other.png"], DisplayInfo: "100%.cdi3.json",
    Expressions: [{ Name: "歡笑", File: "other.exp3.json" }],
    Motions: { Wave: [{ File: "other.motion3.json" }] },
  } });
  save("other.moc3", "dummy");
  save("other.png", "dummy");
  save("100%.cdi3.json", { Parameters: [{ Id: "Turn" }] });
  save("other.exp3.json", { Parameters: [] });
  save("other.motion3.json", { Meta: { Duration: 2 }, Curves: [] });
  save("actor.dafeiyu.model.json", { version: 1, motions: { 打招呼: "moves/wave.motion3.json" } });
  save("other 100%.dafeiyu.model.json", { version: 1, parameters: { headYaw: "Turn" },
    expressions: { 開心: "other.exp3.json" }, motions: { 打招呼: "other.motion3.json" } });
  const a = loadActivityModelCatalog(entry, [], cache)!;
  const b = loadActivityModelCatalog(second, [], cache)!;
  assert.notEqual(a.revision, b.revision);
  assert.deepEqual(a.motions, ["moves/wave.motion3.json"]);
  assert.deepEqual(b.motions, ["other.motion3.json"]);
  assert.deepEqual(b.profile.detected, ["Turn"]);
  assert.equal(b.resolveExpression("開心")?.name, "歡笑");
  assert.equal(bindRig(b.profile, table("Turn"))[0]?.axis, "headYaw");
  assert.equal(a.resolveExpression("開心"), null);
  for (const name of ["other.png", "other.moc3", "other.motion3.json", "other 100%.model3.json"]) {
    assert.ok(!a.assets.has(name) && b.assets.has(name));
  }
  assert.ok(!b.assets.has("actor.moc3"));
  assert.ok(!b.assets.has("other 100%.dafeiyu.model.json"));
  save("other 100%.dafeiyu.model.json", { version: 1, camera: { scale: 1.4 } });
  assert.notEqual(loadActivityModelCatalog(second)!.revision, b.revision);
  assert.equal(loadActivityModelCatalog(entry, [], cache)!.revision, a.revision);
  assert.equal(loadActivityModelCatalog(entry, [], cache)!.cacheHit, true);
});

test("模型快取內容部分損壞或放錯模型時自動重建，未指定快取仍有一致的版本", t => {
  const { cache, entry, save } = fixture(t);
  const first = loadActivityModelCatalog(entry, [], cache)!;
  assert.equal(loadActivityModelCatalog(entry)?.revision, first.revision);
  const cached = path.join(cache, first.revision + ".profile.json");
  const text = readFileSync(cached, "utf8");
  const data = JSON.parse(text);
  data.model.expressions = [null];
  writeFileSync(cached, JSON.stringify(data));
  const rebuilt = loadActivityModelCatalog(entry, [], cache)!;
  assert.ok(!rebuilt.cacheHit);
  assert.deepEqual(rebuilt.expressions, first.expressions);
  save("dafeiyu.model.json", { version: 1, parameters: { headPitch: false } });
  const updated = loadActivityModelCatalog(entry, [], cache)!;
  assert.notEqual(updated.revision, first.revision);
  writeFileSync(path.join(cache, updated.revision + ".profile.json"), text);
  const corrected = loadActivityModelCatalog(entry, [], cache)!;
  assert.ok(!corrected.cacheHit);
  assert.equal(corrected.profile.bindings.headPitch, undefined);
});
