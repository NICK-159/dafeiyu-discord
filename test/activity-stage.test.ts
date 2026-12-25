import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  ActivityServer,
  patchCubism4ColorSupport,
  sanitizeOriginForLog,
  signRoomSessionToken,
  verifyRoomSessionToken,
  verifyDiscordOAuthAccessToken,
} from "../src/activity/activity-server.js";
import { microphoneScript } from "../src/activity/stage-microphone.js";
import { renderActivityHtml } from "../src/activity/activity-page.js";
import {
  loadActivityModelCatalog,
  resolveSafeAssetPath,
} from "../src/activity/model-catalog.js";
import {
  ActivityStageHub,
  computeMouthEnvelopeFromPcm,
  type ActivityStageMessage,
} from "../src/activity/stage-hub.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { generateTestTonePcm } from "../src/voice/voice.js";

const BASE_ENV = {
  LLM_API_URL: "https://llm.example.test/v1/chat/completions",
  LLM_MODEL: "test-model",
};

test("活動重新連線只更新舞台憑證，不重複 AUTHORIZE 或 AUTHENTICATE", async () => {
  const html = renderActivityHtml({ clientId: "app", fadeMs: 6000,
    hasOfficialSdkVendor: false, hasLive2dVendor: false, hasModel: false, allowDevPreview: false });
  const start = html.indexOf("let discordSdk =");
  const end = html.indexOf("requestAnimationFrame(animationLoop);", start);
  let authorizeCalls = 0, authenticateCalls = 0;
  const bodies: any[] = [];
  const connections: string[] = [];
  const sdk = { ready: async () => {}, guildId: "100000000000000001", channelId: "200000000000000001",
    commands: { authorize: async () => { authorizeCalls++; return { code: "one-use-code" }; },
      authenticate: async () => { authenticateCalls++; } } };
  const bootstrap = runInNewContext(html.slice(start, end) + '; bootstrap', {
    URLSearchParams, Promise, Error, Math, AbortSignal, setTimeout, clearTimeout,
    BOOT: { clientId: "app" }, window: { location: { search: "?frame_id=f&instance_id=i" } },
    stageState: { live2dReady: true }, createDiscordSdk: async () => sdk,
    setConnStatus: () => {}, showError: (_: string, detail: string) => assert.fail(detail),
    apiUrl: (value: string) => value,
    fetch: async (_: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ access_token: "oauth-test", wsToken: "stage-" + bodies.length }) };
    }, connectWebSocket: (token: string) => connections.push(token),
  });
  await bootstrap();
  await bootstrap(true);
  await bootstrap(true);
  assert.equal(authorizeCalls, 1);
  assert.equal(authenticateCalls, 1);
  assert.equal(bodies[0].code, "one-use-code");
  assert.equal(bodies[1].accessToken, "oauth-test");
  assert.equal(bodies[2].code, undefined);
  assert.deepEqual(connections, ["stage-1", "stage-2", "stage-3"]);
});

test("OAuth2 舊授權需核對應用程式、identify、使用者及期限", async () => {
  const valid = { application: { id: "app" }, user: { id: "400000000000000001" },
    scopes: ["identify"], expires: new Date(Date.now() + 60000).toISOString() };
  const verify = (data: unknown) => verifyDiscordOAuthAccessToken("app", "oauth-test", (async () =>
    new Response(JSON.stringify(data), { status: 200 })) as typeof fetch);
  assert.equal((await verify(valid)).userId, valid.user.id);
  for (const invalid of [{ ...valid, application: { id: "other" } }, { ...valid, scopes: [] },
    { ...valid, user: {} }, { ...valid, expires: "invalid" }, { ...valid, expires: "2000-01-01" }]) {
    await assert.rejects(verify(invalid));
  }
});

test("後端重啟後以既有 OAuth2 更新舞台憑證，仍重新檢查房間權限", async () => {
  const guildId = "100000000000000001", channelId = "200000000000000001";
  let allowed = true;
  const options = {
    host: "127.0.0.1", port: 0, fadeMs: 6000, clientId: "app", clientSecret: "test",
    hub: new ActivityStageHub(),
    authorizeMember: () => ({ allowed }),
    exchangeOAuthCode: async () => ({ accessToken: "oauth-test", userId: "400000000000000001" }),
    verifyOAuthAccessToken: async (token: string) => {
      if (token !== "oauth-test") throw new Error("invalid");
      return { accessToken: token, userId: "400000000000000001" };
    }, onLog: () => {},
  };
  const first = new ActivityServer(options);
  const second = new ActivityServer(options);
  const auth = (server: ActivityServer, credential: Record<string, string>) => fetch(server.url + "/api/activity/auth", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...credential, guildId, channelId }),
  });
  try {
    await first.start();
    const old = await (await auth(first, { code: "test-code" })).json() as { wsToken: string };
    await first.stop();
    await second.start();
    const renewed = await auth(second, { accessToken: "oauth-test" });
    assert.equal(renewed.status, 200);
    const fresh = await renewed.json() as { wsToken: string };
    assert.notEqual(fresh.wsToken, old.wsToken);
    assert.equal((await fetch(second.url + "/assets/model/test.model3.json?token=" + old.wsToken)).status, 401);
    assert.equal((await auth(second, { accessToken: "invalid" })).status, 401);
    allowed = false;
    assert.equal((await auth(second, { accessToken: "oauth-test" })).status, 403);
  } finally {
    await first.stop();
    await second.stop();
  }
});

test("Activity 遇到後端重啟的 1006 斷線時重新授權而非重用舊憑證", () => {
  const html = renderActivityHtml({ clientId: "app", fadeMs: 6000,
    hasOfficialSdkVendor: false, hasLive2dVendor: false, hasModel: false, allowDevPreview: false });
  const start = html.indexOf("function connectWebSocket(");
  const end = html.indexOf("let discordSdk =", start);
  const sockets: any[] = [];
  const timers: Array<() => void> = [];
  const attempts: boolean[] = [];
  const stageState: any = { ws: null, lipSync: { active: true } };
  class MockSocket {
    handlers: Record<string, (event: any) => void> = {};
    constructor(public url: string) { sockets.push(this); }
    addEventListener(name: string, fn: (event: any) => void) { this.handlers[name] = fn; }
    close() { this.handlers.close({ code: 1000 }); }
  }
  const connect = runInNewContext(html.slice(start, end) + '; connectWebSocket', {
    stageState, WebSocket: MockSocket,
    window: { location: { protocol: "https:", host: "example.test" } },
    apiUrl: (value: string) => value, encodeURIComponent,
    clearTimeout: () => {}, setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    setConnStatus: () => {}, hideError: () => {}, handleServerMessage: () => {},
    bootstrap: (reconnecting: boolean) => attempts.push(reconnecting),
  });
  connect("old-token");
  sockets[0].handlers.close({ code: 1006 });
  assert.equal(stageState.lipSync, null);
  timers[0]();
  assert.deepEqual(attempts, [true]);
  assert.equal(sockets.length, 1);
  connect("new-token");
  sockets[0].handlers.close({ code: 1006 });
  assert.equal(timers.length, 1, "舊 socket 事件不可新增重連");
  assert.match(sockets[1].url, /new-token/);
});

test("Activity RPC 使用 opener、驗證訊息來源並以 UUID 傳送指令", async () => {
  const html = renderActivityHtml({ clientId: "app", fadeMs: 6000,
    hasOfficialSdkVendor: false, hasLive2dVendor: false, hasModel: false, allowDevPreview: false });
  const start = html.indexOf("function createFallbackDiscordClient(");
  const end = html.indexOf("async function createDiscordSdk(", start);
  const sent: any[] = [];
  let listener: (event: any) => void = () => {};
  const opener = { postMessage: (...args: any[]) => sent.push(args) };
  const parent = { opener, postMessage: () => assert.fail("不應傳送至彈出視窗 parent") };
  const client = runInNewContext(html.slice(start, end) + '; createFallbackDiscordClient("app")', {
    URL, URLSearchParams, Map, Set, Promise,
    crypto: { randomUUID: () => "12345678-1234-4234-8234-123456789abc" },
    setTimeout: () => 0,
    document: { referrer: "https://discord.com/channels/example" },
    window: { parent, location: { search: "?frame_id=frame&instance_id=instance", origin: "https://app.discordsays.com" },
      addEventListener: (_: string, cb: typeof listener) => { listener = cb; } },
  });
  let ready = false;
  const waiting = client.ready().then(() => { ready = true; });
  assert.equal(sent[0][1], "https://discord.com");
  assert.equal(sent[0][0][1].frame_id, "frame");
  const data = [1, { cmd: "DISPATCH", evt: "READY" }];
  listener({ source: parent, origin: "https://discord.com", data });
  listener({ source: opener, origin: "https://untrusted.example", data });
  await Promise.resolve();
  assert.equal(ready, false);
  listener({ source: opener, origin: "https://discord.com", data });
  await waiting;
  const auth = client.commands.authorize({ scope: ["identify"] });
  const payload = sent[1][0][1];
  assert.equal(payload.nonce, "12345678-1234-4234-8234-123456789abc");
  listener({ source: opener, origin: "https://discord.com",
    data: [1, { nonce: payload.nonce, data: { code: "test-code" } }] });
  assert.equal((await auth).code, "test-code");
});

function makeTempModelDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dafeiyu-live2d-test-"));
  mkdirSync(path.join(dir, "expressions"), { recursive: true });
  writeFileSync(
    path.join(dir, "dafeiyu.model3.json"),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: "dafeiyu.moc3",
        DisplayInfo: "dafeiyu.cdi3.json",
        Textures: ["texture_00.png"],
        Expressions: [
          { Name: "臉紅", File: "expressions/blush.exp3.json" },
          { Name: "兔牙", File: "expressions/tooth.exp3.json" },
        ],
      },
    }),
    "utf8",
  );
  writeFileSync(path.join(dir, "dafeiyu.cdi3.json"), JSON.stringify({
    Parts: [{ Id: "PartTest", Name: "嘴线" }, { Id: "PartEye", Name: "眼睛" }],
  }));
  writeFileSync(path.join(dir, "dafeiyu.moc3"), Buffer.from("mock-moc3"));
  writeFileSync(
    path.join(dir, "expressions", "blush.exp3.json"),
    JSON.stringify({ Type: "Live2D Expression", Parameters: [{ Id: "ParamCheek", Value: 1, Blend: "Add" }] }),
    "utf8",
  );
  writeFileSync(
    path.join(dir, "expressions", "tooth.exp3.json"),
    JSON.stringify({ Type: "Live2D Expression", Parameters: [{ Id: "ParamTooth", Value: 1, Blend: "Add" }] }),
    "utf8",
  );
  writeFileSync(
    path.join(dir, "expressions", "愛心眼.exp3.json"),
    JSON.stringify({ Type: "Live2D Expression", Parameters: [{ Id: "ParamHeart", Value: 1, Blend: "Overwrite" }] }),
    "utf8",
  );
  return dir;
}

test("立麥依嘴部定位，半身全身切換後重新定位，暫停熄燈，收起後嘴型不會喚醒立麥", () => {
  const layer = { classList: new Set<string>() };
  const stand = { style: { transform: "" } };
  const light = { style: { opacity: "" } };
  const nodes = new Map<string, unknown>([
    ["stage-mic", { classList: { add: (k: string) => layer.classList.add(k), remove: (k: string) => layer.classList.delete(k) } }],
    ["mic-stand", stand], ["mic-light", light],
  ]);
  let moves = 0;
  const model = {
    internalModel: {
      originalHeight: 1200,
      coreModel: { _model: {
        parts: { ids: ["Head", "Lip"] },
        drawables: { count: 3, parentPartIndices: [0, 1, 1], opacities: [1, 0, 1] },
      } },
      getDrawableBounds(index: number) {
        assert.equal(index, 2);
        return { x: 10, y: 20, width: 20, height: 4 };
      },
      localTransform: { apply: (point: unknown) => point },
    },
    toGlobal(point: { x: number; y: number }) {
      moves++;
      return { x: 100 + point.x, y: 50 + point.y };
    },
  };
  const context = {
    document: { getElementById: (key: string) => nodes.get(key) },
    window: { innerWidth: 600, addEventListener() {}, PIXI: { Point: class { constructor(public x: number, public y: number) {} } } },
    stageState: { live2dModel: model, mouthParts: ["Lip"] },
    baseModelX: 300, baseModelY: 360, baseModelScale: 1,
  };
  const mic = runInNewContext(microphoneScript + "; createMicrophone()", context);
  mic.light(1);
  assert.equal(layer.classList.size, 0);
  mic.show(false);
  assert.ok(layer.classList.has("raised"));
  const initial = stand.style.transform;
  assert.equal(moves, 1);
  mic.show(false);
  assert.equal(moves, 1, "進度更新時支架不追著頭部左右晃");
  mic.light(1);
  assert.equal(light.style.opacity, "1");
  mic.show(true);
  mic.light(1);
  assert.equal(light.style.opacity, "0");
  assert.ok(layer.classList.has("raised"));
  context.baseModelScale = 0.5;
  mic.place();
  assert.notEqual(stand.style.transform, initial);
  assert.equal(moves, 2);
  context.stageState.mouthParts = [];
  mic.place();
  assert.doesNotMatch(stand.style.transform, /NaN|undefined/);
  assert.equal(moves, 2);
  mic.hide();
  mic.light(1);
  assert.equal(layer.classList.size, 0);
});

test("loadActivityModelCatalog 掃描 .model3.json 與 .exp3.json、支援繁簡對應與排除清單", () => {
  const dir = makeTempModelDir();
  try {
    const catalog = loadActivityModelCatalog(dir, ["兔牙"]);
    assert.ok(catalog);
    assert.equal(catalog.modelName, "dafeiyu");
    assert.equal(catalog.modelEntryFile, "dafeiyu.model3.json");
    assert.deepEqual(
      catalog.expressions.map((e) => e.name).sort((a, b) => a.localeCompare(b)),
      ["愛心眼", "臉紅"].sort((a, b) => a.localeCompare(b)),
    );
    // 排除清單不可命中
    assert.equal(catalog.resolveExpression("兔牙"), null);
    // 簡體輸入可解析繁體表情
    assert.equal(catalog.resolveExpression("脸红")?.file, "expressions/blush.exp3.json");
    assert.equal(catalog.resolveExpression("爱心眼")?.name, "愛心眼");
    // 系統提示詞包含內建肢體動作與可用表情，且不含排除項
    const prompt = catalog.getPromptCapabilitySection();
    assert.match(prompt, /點頭/);
    assert.match(prompt, /臉紅/);
    assert.ok(!prompt.includes("兔牙"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSafeAssetPath 嚴格阻擋路徑穿越與不允許副檔名", () => {
  const dir = makeTempModelDir();
  try {
    assert.ok(resolveSafeAssetPath(dir, "dafeiyu.model3.json"));
    assert.ok(resolveSafeAssetPath(dir, "expressions/blush.exp3.json"));
    assert.equal(resolveSafeAssetPath(dir, "../.env"), null);
    assert.equal(resolveSafeAssetPath(dir, "%2e%2e/%2e%2e/.env"), null);
    assert.equal(resolveSafeAssetPath(dir, "expressions\\blush.exp3.json"), null);
    assert.equal(resolveSafeAssetPath(dir, "secret.env"), null);
    assert.equal(resolveSafeAssetPath(dir, "db.sqlite"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ActivityStageHub 嚴格依 guildId 隔離不同語音房狀態、嘴型包與表情指令", async () => {
  const dir = makeTempModelDir();
  try {
    const catalog = loadActivityModelCatalog(dir);
    const hub = new ActivityStageHub({ modelCatalog: catalog, expressionAutoResetMs: 40 });
    const eventsA: ActivityStageMessage[] = [];
    const eventsB: ActivityStageMessage[] = [];

    const unsubA = hub.subscribe("guild-A", (msg) => eventsA.push(msg), "vc-A");
    const unsubB = hub.subscribe("guild-B", (msg) => eventsB.push(msg), "vc-B");

    // 訂閱即刻各自收到自己的快照
    assert.equal(eventsA.length, 1);
    assert.equal(eventsB.length, 1);

    // A 房更新字幕、嘴型與表情：只有 A 房收到，B 房完全不受影響
    hub.updateVoiceOverlay("guild-A", "vc-A", {
      state: "speaking",
      speaker: "小明",
      userText: "大肥魚早安",
      replyText: "早安呀！",
    });
    hub.startLipSync("guild-A", generateTestTonePcm(200, 0.3));
    hub.applyDirectives("guild-A", ["點頭", "臉紅"]);

    assert.equal(eventsB.length, 1, "A 房事件絕不可洩漏給 B 房");
    const snapA = hub.getSnapshot("guild-A");
    assert.equal(snapA.replyText, "早安呀！");
    assert.deepEqual(snapA.activeExpressions, ["臉紅"]);
    assert.equal(snapA.activeGesture?.name, "點頭");
    assert.ok((snapA.lipSync?.values.length ?? 0) >= 3);
    assert.ok(snapA.lipSync!.values.some((v) => v > 0.2));

    // 靜音 PCM 產出全 0 嘴型包
    const silent = computeMouthEnvelopeFromPcm(Buffer.alloc(48000));
    assert.ok(silent.length > 0 && silent.every((v) => v === 0));

    // 自動恢復計時後表情歸零
    // 輪詢而非固定等待：機器忙碌時重設計時器會晚於固定的睡眠時間才跑
    for (let i = 0; i < 1000 && hub.getSnapshot("guild-A").activeExpressions.length > 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(hub.getSnapshot("guild-A").activeExpressions, []);

    // B 房獨立更新與清除 A 房不影響 B 房
    hub.updateVoiceOverlay("guild-B", "vc-B", { state: "thinking", replyText: "B房思考中" });
    hub.clearGuild("guild-A");
    assert.equal(hub.getSnapshot("guild-A").state, "idle");
    assert.equal(hub.getSnapshot("guild-B").replyText, "B房思考中");

    unsubA();
    unsubB();
    hub.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signRoomSessionToken 與 verifyRoomSessionToken 驗證簽章、篡改與過期", () => {
  const secret = Buffer.from("0123456789abcdef0123456789abcdef");
  const token = signRoomSessionToken(
    { guildId: "111111111111111111", channelId: "222222222222222222", userId: "333333333333333333", exp: 2000 },
    secret,
  );
  assert.deepEqual(verifyRoomSessionToken(token, secret, 1000), {
    guildId: "111111111111111111",
    channelId: "222222222222222222",
    userId: "333333333333333333",
    exp: 2000,
  });
  assert.equal(verifyRoomSessionToken(token, secret, 2001), null, "過期憑證必須拒收");
  assert.equal(verifyRoomSessionToken(`${token}x`, secret, 1000), null, "篡改簽章必須拒收");
});

test("ActivityServer 驗證 OAuth2、保護模型資產並透過 WebSocket 依房間分流推播", async () => {
  const dir = makeTempModelDir();
  const catalog = loadActivityModelCatalog(dir);
  const hub = new ActivityStageHub({ modelCatalog: catalog });
  const guildA = "100000000000000001";
  const guildB = "100000000000000002";
  const channelA = "200000000000000001";
  const channelB = "200000000000000002";

  const server = new ActivityServer({
    host: "127.0.0.1",
    port: 0,
    fadeMs: 5000,
    clientId: "300000000000000001",
    clientSecret: "test-secret",
    hub,
    modelCatalog: catalog,
    exchangeOAuthCode: async (code) => ({
      accessToken: `acc-${code}`,
      userId: code === "code-a" ? "400000000000000001" : "400000000000000002",
    }),
    authorizeMember: async (guildId, _channelId, userId) => {
      if (guildId === guildA && userId === "400000000000000001") return { allowed: true };
      if (guildId === guildB && userId === "400000000000000002") return { allowed: true };
      return { allowed: false, reason: "無權限觀看此房間" };
    },
    onLog: () => undefined,
  });

  try {
    await server.start();
    const base = server.url;

    // 1. 首頁與 /health 正常，且頁面不使用 innerHTML
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("大肥魚語音舞台"));
    assert.ok(!html.includes("innerHTML"));

    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; modelLoaded: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.modelLoaded, true);

    // 2. 未帶憑證不可下載本機模型資產
    const unauthModel = await fetch(`${base}/assets/model/dafeiyu.model3.json`);
    assert.equal(unauthModel.status, 401);

    // 3. 跨服未授權成員認證必被拒（403）
    const deniedRes = await fetch(`${base}/.proxy/api/activity/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "code-a", guildId: guildB, channelId: channelB }),
    });
    assert.equal(deniedRes.status, 403);

    // 4. 合法成員透過 /.proxy 取得 wsToken 並可讀取模型檔（但路徑穿越仍被阻擋）
    const authARes = await fetch(`${base}/.proxy/api/activity/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "code-a", guildId: guildA, channelId: channelA }),
    });
    assert.equal(authARes.status, 200);
    const authA = (await authARes.json()) as { wsToken: string; model: { enabled: boolean; entryFile: string } };
    assert.ok(authA.wsToken);
    assert.equal(authA.model.enabled, true);
    assert.equal(authA.model.entryFile, "dafeiyu.model3.json");
    assert.deepEqual(authA.model.mouthParts, ["PartTest"]);

    const modelRes = await fetch(`${base}/assets/model/dafeiyu.model3.json?token=${encodeURIComponent(authA.wsToken)}`);
    assert.equal(modelRes.status, 200);

    const traversalRes = await fetch(
      `${base}/assets/model/expressions/%2e%2e/%2e%2e/package.json?token=${encodeURIComponent(authA.wsToken)}`,
    );
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    const forbiddenExtRes = await fetch(
      `${base}/assets/model/secret.env?token=${encodeURIComponent(authA.wsToken)}`,
    );
    assert.equal(forbiddenExtRes.status, 403);

    // 5. WebSocket 連線：A 房與 B 房各自只收自己的推播，無效 token 拒連
    const authBRes = await fetch(`${base}/api/activity/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "code-b", guildId: guildB, channelId: channelB }),
    });
    const authB = (await authBRes.json()) as { wsToken: string };

    const require = createRequire(import.meta.url);
    const WsClient = require("ws") as new (url: string, options?: { origin?: string }) => {
      on(ev: string, fn: (...args: unknown[]) => void): void;
      close(): void;
    };

    const wsOrigin = { origin: "https://300000000000000001.discordsays.com" };
    const wsA = new WsClient(`ws://127.0.0.1:${server.port}/.proxy/ws?token=${encodeURIComponent(authA.wsToken)}`, wsOrigin);
    const wsB = new WsClient(`ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(authB.wsToken)}`, wsOrigin);
    const msgsA: ActivityStageMessage[] = [];
    const msgsB: ActivityStageMessage[] = [];

    await Promise.all([
      new Promise<void>((resolve, reject) => {
        wsA.on("open", () => resolve());
        wsA.on("error", (e) => reject(e));
      }),
      new Promise<void>((resolve, reject) => {
        wsB.on("open", () => resolve());
        wsB.on("error", (e) => reject(e));
      }),
    ]);

    wsA.on("message", (buf) => msgsA.push(JSON.parse(String(buf)) as ActivityStageMessage));
    wsB.on("message", (buf) => msgsB.push(JSON.parse(String(buf)) as ActivityStageMessage));

    // 等待初始 snapshot 後推播 A 房事件
    await new Promise((r) => setTimeout(r, 40));
    const beforeBCount = msgsB.length;
    hub.updateVoiceOverlay(guildA, channelA, {
      state: "speaking",
      speaker: "小明",
      replyText: "只有A房看得到",
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(msgsA.some((m) => m.type === "stage_update" && m.room.replyText === "只有A房看得到"));
    assert.equal(msgsB.length, beforeBCount, "B 房 WebSocket 不應收到任何 A 房訊息");

    wsA.close();
    wsB.close();
  } finally {
    await server.stop();
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderActivityHtml 與 loadAppConfig 驗證 Discord Activity 設定", () => {
  const html = renderActivityHtml({
    clientId: "300000000000000001",
    fadeMs: 6000,
    hasOfficialSdkVendor: false,
    hasLive2dVendor: true,
    hasModel: true,
    allowDevPreview: false,
  });
  assert.ok(html.includes("300000000000000001"));
  assert.ok(!html.includes("innerHTML"));

  assert.equal(loadAppConfig(BASE_ENV).activity.enabled, false);
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, ACTIVITY_ENABLED: "true" }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadAppConfig({
        ...BASE_ENV,
        ACTIVITY_ENABLED: "true",
        DISCORD_CLIENT_ID: "300000000000000001",
      }),
    ConfigError,
  );

  const cfg = loadAppConfig({
    ...BASE_ENV,
    ACTIVITY_ENABLED: "true",
    DISCORD_CLIENT_ID: "300000000000000001",
    DISCORD_CLIENT_SECRET: "secret-123",
    ACTIVITY_PORT: "3035",
    ACTIVITY_MODEL_DIR: "data/live2d-model",
  });
  assert.equal(cfg.activity.enabled, true);
  assert.equal(cfg.activity.port, 3035);
  assert.equal(cfg.activity.strictVoiceCheck, true);
  assert.ok(cfg.activity.modelDir?.endsWith(path.join("data", "live2d-model")));
});

test("patchCubism4ColorSupport 補上 MultiplyColor 與 ScreenColor 著色器並保持有效語法", () => {
  const untouched = patchCubism4ColorSupport("console.log('unrelated');");
  assert.equal(untouched, "console.log('unrelated');");

  const vendorFile = path.resolve(process.cwd(), "data", "activity-vendor", "pixi-live2d-cubism4.min.js");
  if (existsSync(vendorFile)) {
    const raw = readFileSync(vendorFile, "utf8");
    const patched = patchCubism4ColorSupport(raw);
    assert.notEqual(patched, raw, "應成功套用 Cubism 4.2/5.0 色彩著色器補丁");
    assert.ok(patched.includes("u_multiplyColor"));
    assert.ok(patched.includes("u_screenColor"));
    assert.ok(patched.includes("uniformMultiplyColorLocation"));
    assert.ok(patched.includes("uniformScreenColorLocation"));
    assert.ok(patched.includes("_clippingMaskBufferSize=2048"));
    assert.equal(patchCubism4ColorSupport(patched), patched, "重複執行應為冪等");
    // 驗證補丁後的整份腳本仍為合法 JavaScript 語法
    assert.doesNotThrow(() => new Function(patched));
  }
});

// ---- 安全性修正回歸測試 ----

const TEST_CLIENT_ID = "300000000000000001";
const TEST_ORIGIN = `https://${TEST_CLIENT_ID}.discordsays.com`;
const TEST_SECRET = Buffer.from("fedcba9876543210fedcba9876543210");
const GUILD = "100000000000000001";
const VC_1 = "200000000000000001";
const VC_2 = "200000000000000002";
const USER = "400000000000000001";

interface TestWs {
  on(ev: string, fn: (...args: any[]) => void): void;
  close(): void;
}
const wsRequire = createRequire(import.meta.url);
const TestWsClient = wsRequire("ws") as new (
  url: string,
  options?: { origin?: string; headers?: Record<string, string> },
) => TestWs;

function makeServer(extra: Partial<ConstructorParameters<typeof ActivityServer>[0]> = {}): {
  server: ActivityServer;
  hub: ActivityStageHub;
} {
  const hub = new ActivityStageHub();
  const server = new ActivityServer({
    host: "127.0.0.1",
    port: 0,
    fadeMs: 5000,
    clientId: TEST_CLIENT_ID,
    clientSecret: "test-secret",
    hub,
    sessionSecret: TEST_SECRET,
    authorizeMember: () => ({ allowed: true }),
    onLog: () => undefined,
    ...extra,
  });
  return { server, hub };
}

function roomToken(expInMs = 60_000, guildId = GUILD, channelId = VC_1): string {
  return signRoomSessionToken({ guildId, channelId, userId: USER, exp: Date.now() + expInMs }, TEST_SECRET);
}

/** 嘗試建立 WebSocket：回傳 open 後的連線，或升級被拒時的 HTTP 狀態碼。 */
function tryConnect(
  url: string,
  options?: { origin?: string; headers?: Record<string, string> },
): Promise<{ ws?: TestWs; status?: number; messages: ActivityStageMessage[] }> {
  return new Promise((resolve, reject) => {
    const messages: ActivityStageMessage[] = [];
    const ws = new TestWsClient(url, options);
    ws.on("message", (buf: unknown) => messages.push(JSON.parse(String(buf)) as ActivityStageMessage));
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("unexpected-response", (_req: unknown, res: { statusCode: number }) => {
      resolve({ status: res.statusCode, messages });
    });
    ws.on("error", (err: Error) => {
      if (!/Unexpected server response/.test(err.message)) reject(err);
    });
  });
}

function waitClose(ws: TestWs, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待關閉逾時")), timeoutMs);
    ws.on("close", (code: number) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("ActivityStageHub 同伺服器不同語音頻道不外洩字幕、嘴型與表情，機器人換頻道時清空舊頻道", () => {
  const hub = new ActivityStageHub({ expressionAutoResetMs: 0 });
  const vc1: ActivityStageMessage[] = [];
  const vc2: ActivityStageMessage[] = [];
  hub.subscribe(GUILD, (m) => vc1.push(m), VC_1);

  hub.updateVoiceOverlay(GUILD, VC_1, { state: "speaking", speaker: "小明", replyText: "只給一號房" });
  hub.startLipSync(GUILD, generateTestTonePcm(200, 0.3));
  hub.applyDirectives(GUILD, ["點頭", "開心"]);

  // 後加入的二號房訂閱者只拿到閒置空白快照，且訂閱不改寫房間頻道與快照
  hub.subscribe(GUILD, (m) => vc2.push(m), VC_2);
  assert.equal(vc2.length, 1);
  assert.equal(vc2[0]!.type, "snapshot");
  const blank = (vc2[0] as { room: { replyText: string; state: string; channelId: string; lipSync: unknown } }).room;
  assert.equal(blank.replyText, "");
  assert.equal(blank.state, "idle");
  assert.equal(blank.channelId, VC_2);
  assert.equal(blank.lipSync, null);
  assert.equal(hub.getSnapshot(GUILD).channelId, VC_1);
  assert.equal(hub.getSnapshot(GUILD).replyText, "只給一號房");

  // 一號房推播不會送到二號房；嘴型包帶 channelId
  hub.updateVoiceOverlay(GUILD, VC_1, { state: "speaking", replyText: "第二句" });
  hub.startLipSync(GUILD, generateTestTonePcm(200, 0.3));
  hub.stopLipSync(GUILD);
  assert.equal(vc2.length, 1, "二號房不可收到一號房任何推播");
  const lip = vc1.find((m) => m.type === "lipsync_start");
  assert.ok(lip && lip.type === "lipsync_start");
  assert.equal(lip.channelId, VC_1);
  assert.ok(vc1.some((m) => m.type === "live2d_update"));

  // 機器人被移到二號房：一號房觀眾收到清空，之後只有二號房收到新字幕
  const vc1Before = vc1.length;
  hub.setGuildChannel(GUILD, VC_2);
  const cleared = vc1[vc1Before];
  assert.ok(cleared && cleared.type === "stage_update");
  assert.equal(cleared.room.replyText, "");
  assert.equal(cleared.room.state, "idle");
  hub.updateVoiceOverlay(GUILD, VC_2, { state: "speaking", replyText: "換到二號房" });
  assert.equal(vc1.length, vc1Before + 1);
  assert.ok(vc2.some((m) => m.type === "stage_update" && m.room.replyText === "換到二號房"));

  // 語音事件帶不同頻道也視為切換，舊頻道（二號房）清空
  const vc2Before = vc2.length;
  hub.updateVoiceOverlay(GUILD, VC_1, { state: "thinking" });
  const vc2Cleared = vc2[vc2Before];
  assert.ok(vc2Cleared && vc2Cleared.type === "stage_update");
  assert.equal(vc2Cleared.room.replyText, "");
  hub.dispose();
});

test("ActivityStageHub.getSnapshot 不建立房間", () => {
  const hub = new ActivityStageHub();
  const snap = hub.getSnapshot("100000000000000099");
  assert.equal(snap.state, "idle");
  assert.equal((hub as unknown as { rooms: Map<string, unknown> }).rooms.size, 0);
  const unsub = hub.subscribe("100000000000000099", () => undefined, VC_1);
  assert.equal((hub as unknown as { rooms: Map<string, unknown> }).rooms.size, 1);
  unsub();
  assert.equal((hub as unknown as { rooms: Map<string, unknown> }).rooms.size, 0, "閒置且無訂閱者的房間應釋放");
  hub.dispose();
});

test("WebSocket 升級檢查 Origin 白名單且不接受 Cookie 憑證", async () => {
  const { server, hub } = makeServer();
  try {
    await server.start();
    const token = roomToken();
    const url = `ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(token)}`;

    assert.equal((await tryConnect(url, { origin: "https://evil.example" })).status, 403);
    assert.equal((await tryConnect(url, { origin: "https://999999999999999999.discordsays.com" })).status, 403);
    assert.equal((await tryConnect(url)).status, 403, "缺少 Origin 必須拒絕");
    // 非 dev 模式不接受本機 Origin
    assert.equal((await tryConnect(url, { origin: `http://127.0.0.1:${server.port}` })).status, 403);

    const cookieOnly = await tryConnect(`ws://127.0.0.1:${server.port}/ws`, {
      origin: TEST_ORIGIN,
      headers: { Cookie: `dafeiyu_activity_session=${token}` },
    });
    assert.equal(cookieOnly.status, 401, "WebSocket 不可接受僅有 Cookie 的憑證");

    // 正確 Origin（大小寫不敏感）+ query token 通過
    const ok = await tryConnect(url, { origin: TEST_ORIGIN.toUpperCase().replace("HTTPS", "https") });
    assert.ok(ok.ws);
    const bearer = await tryConnect(`ws://127.0.0.1:${server.port}/.proxy/ws`, {
      origin: TEST_ORIGIN,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.ok(bearer.ws);
    ok.ws!.close();
    bearer.ws!.close();
  } finally {
    await server.stop();
    hub.dispose();
  }
});

test("WebSocket 推播依憑證頻道過濾：同伺服器其他語音頻道只看到閒置狀態", async () => {
  const { server, hub } = makeServer();
  try {
    await server.start();
    hub.updateVoiceOverlay(GUILD, VC_1, { state: "speaking", replyText: "一號房秘密" });
    const c1 = await tryConnect(`ws://127.0.0.1:${server.port}/ws?token=${roomToken(60_000, GUILD, VC_1)}`, { origin: TEST_ORIGIN });
    const c2 = await tryConnect(`ws://127.0.0.1:${server.port}/ws?token=${roomToken(60_000, GUILD, VC_2)}`, { origin: TEST_ORIGIN });
    await sleep(40);
    hub.updateVoiceOverlay(GUILD, VC_1, { state: "speaking", replyText: "一號房第二句" });
    hub.startLipSync(GUILD, generateTestTonePcm(200, 0.3));
    await sleep(40);
    assert.ok(c1.messages.some((m) => m.type === "snapshot" && m.room.replyText === "一號房秘密"));
    assert.ok(c1.messages.some((m) => m.type === "lipsync_start"));
    assert.equal(c2.messages.length, 1);
    assert.ok(c2.messages[0]!.type === "snapshot" && c2.messages[0]!.room.replyText === "");
    assert.ok(!JSON.stringify(c2.messages).includes("一號房"));
    c1.ws!.close();
    c2.ws!.close();
  } finally {
    await server.stop();
    hub.dispose();
  }
});

test("WebSocket 憑證到期即中斷連線", async () => {
  const { server, hub } = makeServer();
  try {
    await server.start();
    const conn = await tryConnect(`ws://127.0.0.1:${server.port}/ws?token=${roomToken(300)}`, { origin: TEST_ORIGIN });
    assert.ok(conn.ws);
    assert.equal(await waitClose(conn.ws!), 4001);
    assert.equal(hub.getSubscriberCount(GUILD), 0);
  } finally {
    await server.stop();
    hub.dispose();
  }
});

test("嚴格語音檢查：成員離開語音頻道（事件或快取重查）即中斷，寬鬆模式不中斷", async () => {
  let inVoice = true;
  const strict = makeServer({ strictVoiceCheck: true, isMemberInVoiceChannel: () => inVoice });
  const lenient = makeServer({ strictVoiceCheck: false, isMemberInVoiceChannel: () => false });
  try {
    await strict.server.start();
    await lenient.server.start();
    const strictUrl = `ws://127.0.0.1:${strict.server.port}/ws?token=${roomToken()}`;

    // 1. voiceStateUpdate 事件：同頻道或其他成員不影響；本人換到其他頻道即中斷
    const a = await tryConnect(strictUrl, { origin: TEST_ORIGIN });
    const aClosed = waitClose(a.ws!);
    strict.server.handleMemberVoiceStateUpdate(GUILD, USER, VC_1);
    strict.server.handleMemberVoiceStateUpdate(GUILD, "400000000000000009", null);
    await sleep(30);
    assert.equal(strict.hub.getSubscriberCount(GUILD), 1);
    strict.server.handleMemberVoiceStateUpdate(GUILD, USER, VC_2);
    assert.equal(await aClosed, 4003);

    // 2. 定期以快取重查（不打 REST）
    const b = await tryConnect(strictUrl, { origin: TEST_ORIGIN });
    const bClosed = waitClose(b.ws!);
    (strict.server as unknown as { sweepSessions(now: number): void }).sweepSessions(Date.now());
    await sleep(30);
    assert.equal(strict.hub.getSubscriberCount(GUILD), 1, "仍在語音中不應中斷");
    inVoice = false;
    (strict.server as unknown as { sweepSessions(now: number): void }).sweepSessions(Date.now());
    assert.equal(await bClosed, 4003);

    // 3. 寬鬆模式不因離開語音而中斷，但效期仍套用
    const c = await tryConnect(`ws://127.0.0.1:${lenient.server.port}/ws?token=${roomToken()}`, { origin: TEST_ORIGIN });
    lenient.server.handleMemberVoiceStateUpdate(GUILD, USER, null);
    (lenient.server as unknown as { sweepSessions(now: number): void }).sweepSessions(Date.now());
    await sleep(30);
    assert.equal(lenient.hub.getSubscriberCount(GUILD), 1);
    const cClosed = waitClose(c.ws!);
    (lenient.server as unknown as { sweepSessions(now: number): void }).sweepSessions(Date.now() + 120_000);
    assert.equal(await cClosed, 4001);
  } finally {
    await strict.server.stop();
    await lenient.server.stop();
    strict.hub.dispose();
    lenient.hub.dispose();
  }
});

test("本機預覽憑證僅發給 loopback 直連、強制 dev: 命名空間並拒絕對外綁定", async () => {
  const { server, hub } = makeServer({ allowDevPreview: true });
  try {
    await server.start();
    const devAuth = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${server.url}/api/activity/dev-auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    const okRes = await devAuth({ guildId: "my-preview" });
    assert.equal(okRes.status, 200);
    const ok = (await okRes.json()) as { guildId: string; channelId: string; wsToken: string };
    assert.equal(ok.guildId, "dev:my-preview");
    assert.ok(ok.channelId.startsWith("dev:"));
    assert.equal(verifyRoomSessionToken(ok.wsToken, TEST_SECRET)?.guildId, "dev:my-preview");
    assert.equal(((await (await devAuth({})).json()) as { guildId: string }).guildId, "dev:dev-preview");

    // 純數字（真實伺服器 snowflake）一律拒絕，不可借預覽取得真實房間
    assert.equal((await devAuth({ guildId: GUILD })).status, 400);
    assert.equal((await devAuth({ guildId: `dev:${GUILD}` })).status, 400);
    assert.equal((await devAuth({ guildId: "../x" })).status, 400);

    // 經 Cloudflare Tunnel 等代理轉入（雖然 remoteAddress 也是 loopback）必須拒絕
    for (const header of ["cf-connecting-ip", "x-forwarded-for", "cf-ray", "x-real-ip", "forwarded"]) {
      assert.equal((await devAuth({}, { [header]: "203.0.113.5" })).status, 403, header);
    }

    // 非 loopback 來源
    let status = 0;
    const fakeRes = {
      headersSent: false,
      writeHead(code: number) { status = code; return this; },
      end() { return this; },
    };
    await (server as unknown as {
      handleDevAuth(req: unknown, res: unknown): Promise<void>;
    }).handleDevAuth({ socket: { remoteAddress: "192.168.1.20" }, headers: {} }, fakeRes);
    assert.equal(status, 403);

    // dev 模式額外允許本機 Origin 的 WebSocket
    const local = await tryConnect(`ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(ok.wsToken)}`, {
      origin: `http://localhost:${server.port}`,
    });
    assert.ok(local.ws);
    local.ws!.close();
  } finally {
    await server.stop();
    hub.dispose();
  }

  const exposed = makeServer({ allowDevPreview: true, host: "0.0.0.0" });
  await assert.rejects(exposed.server.start(), /loopback/);
  exposed.hub.dispose();
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, ACTIVITY_DEV_PREVIEW: "true", ACTIVITY_HOST: "0.0.0.0" }),
    ConfigError,
  );
  assert.equal(
    loadAppConfig({ ...BASE_ENV, ACTIVITY_DEV_PREVIEW: "true", ACTIVITY_HOST: "127.0.0.1" }).activity.allowDevPreview,
    true,
  );
});

test("模型資產的 Cookie 憑證需同源（Sec-Fetch-Site／Origin），query token 不受影響", async () => {
  const dir = makeTempModelDir();
  const catalog = loadActivityModelCatalog(dir);
  const { server, hub } = makeServer({ modelCatalog: catalog });
  try {
    await server.start();
    const token = roomToken();
    const cookie = { Cookie: `dafeiyu_activity_session=${token}` };
    const get = (headers: Record<string, string>, query = "") =>
      fetch(`${server.url}/assets/model/dafeiyu.moc3${query}`, { headers });
    assert.equal((await get({ ...cookie, "Sec-Fetch-Site": "same-origin" })).status, 200);
    assert.equal((await get(cookie)).status, 200, "代理剝除 Sec-Fetch-* 時退回 SameSite Cookie 保護");
    assert.equal((await get({ ...cookie, "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await get({ ...cookie, Origin: "https://evil.example" })).status, 403);
    assert.equal((await get({ ...cookie, Origin: TEST_ORIGIN, "Sec-Fetch-Site": "same-origin" })).status, 200);
    assert.equal((await get({ "Sec-Fetch-Site": "cross-site" }, `?token=${encodeURIComponent(token)}`)).status, 200);
  } finally {
    await server.stop();
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSafeAssetPath 拒絕含 ':' 的路徑段並以 realpath 阻擋 symlink 逃逸", () => {
  const dir = makeTempModelDir();
  const outside = mkdtempSync(path.join(os.tmpdir(), "dafeiyu-live2d-outside-"));
  try {
    assert.equal(resolveSafeAssetPath(dir, "C:/Windows/win.ini.json"), null);
    assert.equal(resolveSafeAssetPath(dir, "dafeiyu.model3.json:secret.json"), null);
    assert.equal(resolveSafeAssetPath(dir, "expressions/a%3Ab.exp3.json"), null);
    assert.equal(resolveSafeAssetPath(dir, "missing.json"), null);

    writeFileSync(path.join(outside, "secret.json"), "{}", "utf8");
    let linked = false;
    try {
      // Windows 一般權限可建立 junction；其他平台使用目錄 symlink
      symlinkSync(outside, path.join(dir, "linked"), process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.equal(resolveSafeAssetPath(dir, "linked/secret.json"), null, "symlink 指向根目錄外必須拒絕");
    }
    assert.ok(resolveSafeAssetPath(dir, "expressions/blush.exp3.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

function loadStageScript(options: { fetch?: (url: string, init: any) => Promise<any>; tryInitLive2d?: () => Promise<void>;
  live2dReady?: boolean } = {}) {
  const html = renderActivityHtml({ clientId: "app", fadeMs: 6000,
    hasOfficialSdkVendor: false, hasLive2dVendor: false, hasModel: false, allowDevPreview: false });
  const start = html.indexOf("function connectWebSocket(");
  const end = html.indexOf("requestAnimationFrame(animationLoop);", start);
  const sockets: any[] = [];
  const timers: Array<{ fn: () => unknown; ms: number; cleared: boolean }> = [];
  const errors: string[] = [];
  let fetchCount = 0, live2dCalls = 0, reloads = 0;
  const stageState: any = { ws: null, lipSync: null, live2dReady: options.live2dReady ?? true };
  class MockSocket {
    handlers: Record<string, (event: any) => void> = {};
    constructor(public url: string) { sockets.push(this); }
    addEventListener(name: string, fn: (event: any) => void) { this.handlers[name] = fn; }
    close() {}
  }
  const sdk = { ready: async () => {}, guildId: "100000000000000001", channelId: "200000000000000001",
    commands: { authorize: async () => ({ code: "one-use-code" }), authenticate: async () => {} } };
  const bootstrap = runInNewContext(html.slice(start, end) + '; bootstrap', {
    URLSearchParams, Promise, Error, Math, AbortSignal, encodeURIComponent,
    BOOT: { clientId: "app" },
    window: { location: { search: "?frame_id=f&instance_id=i", protocol: "https:", host: "example.test",
      reload: () => { reloads++; } } },
    stageState, WebSocket: MockSocket, createDiscordSdk: async () => sdk,
    setTimeout: (fn: () => unknown, ms: number) => { timers.push({ fn, ms, cleared: false }); return timers.length; },
    clearTimeout: (id: number) => { if (id && timers[id - 1]) timers[id - 1].cleared = true; },
    setConnStatus: () => {}, hideError: () => {}, handleServerMessage: () => {},
    showError: (title: string) => errors.push(title), apiUrl: (value: string) => value,
    tryInitLive2d: () => { live2dCalls++; return options.tryInitLive2d ? options.tryInitLive2d() : Promise.resolve(); },
    fetch: async (url: string, init: any) => {
      fetchCount++;
      if (options.fetch) return options.fetch(url, init);
      return { ok: true, status: 200, json: async () => ({ access_token: "oauth-test", wsToken: "stage-" + fetchCount }) };
    },
  });
  /** 尚未清除、且會呼叫 bootstrap 的重連計時器。 */
  const pendingReconnects = () => timers.filter((t) => !t.cleared && String(t.fn).includes("bootstrap"));
  const runReconnect = async () => {
    const list = pendingReconnects();
    assert.equal(list.length, 1, "應恰有一個待執行的重連計時器");
    list[0].cleared = true;
    await list[0].fn();
  };
  return { bootstrap, stageState, sockets, timers, errors, pendingReconnects, runReconnect,
    get reloads() { return reloads; },
    get fetchCount() { return fetchCount; }, get live2dCalls() { return live2dCalls; } };
}

test("Activity WebSocket 未穩定即關閉時指數退避，連續 8 次停止並提示；穩定 10 秒才歸零", async () => {
  const stage = loadStageScript();
  await stage.bootstrap();
  const delays: number[] = [];
  for (let i = 0; i < 7; i++) {
    stage.sockets.at(-1).handlers.close({ code: 1006 });
    delays.push(stage.pendingReconnects()[0].ms);
    await stage.runReconnect();
  }
  assert.deepEqual(delays, [2500, 5000, 10000, 20000, 40000, 60000, 60000]);
  assert.equal(stage.errors.length, 0);
  stage.sockets.at(-1).handlers.close({ code: 1006 });
  assert.equal(stage.pendingReconnects().length, 0, "第 8 次失敗後不再排程重連");
  assert.equal(stage.stageState.reconnectStopped, true);
  assert.match(stage.errors.at(-1)!, /舞台連線失敗，請關閉活動後重新開啟/);
  await stage.bootstrap(true);
  assert.equal(stage.fetchCount, 8, "停止後 bootstrap 不再送出授權");
});

test("Activity 連上即斷的循環同樣退避並停止；穩定後斷線以基準延遲重連", async () => {
  const stage = loadStageScript();
  await stage.bootstrap();
  // 穩定 10 秒後斷線：計數歸零，以基準 2.5 秒重連
  stage.stageState.wsFailures = 3;
  stage.sockets.at(-1).handlers.open({});
  const stableTimer = stage.timers.filter((t) => t.ms === 10000 && !String(t.fn).includes("bootstrap")).at(-1)!;
  stableTimer.fn();
  assert.equal(stage.stageState.wsFailures, 0);
  stage.sockets.at(-1).handlers.close({ code: 1006 });
  assert.equal(stage.pendingReconnects()[0].ms, 2500);
  await stage.runReconnect();
  assert.equal(stage.stageState.wsFailures, 0);

  const delays: number[] = [];
  for (let i = 0; i < 8; i++) {
    stage.sockets.at(-1).handlers.open({});
    stage.sockets.at(-1).handlers.close({ code: 1006 });
    const next = stage.pendingReconnects();
    if (next.length === 0) break;
    delays.push(next[0].ms);
    await stage.runReconnect();
  }
  assert.deepEqual(delays, [2500, 5000, 10000, 20000, 40000, 60000, 60000]);
  assert.equal(stage.stageState.reconnectStopped, true);
  assert.match(stage.errors.at(-1)!, /舞台連線失敗/);
});

test("Activity 4001 到期以最小延遲重新授權、4003 離開頻道停止重連", async () => {
  const stage = loadStageScript();
  await stage.bootstrap();
  stage.sockets.at(-1).handlers.open({});
  stage.sockets.at(-1).handlers.close({ code: 4001 });
  assert.equal(stage.pendingReconnects()[0].ms, 1000);
  await stage.runReconnect();
  assert.equal(stage.fetchCount, 2);
  assert.equal(stage.sockets.length, 2);
  stage.sockets.at(-1).handlers.open({});
  stage.sockets.at(-1).handlers.close({ code: 4003 });
  assert.equal(stage.pendingReconnects().length, 0);
  assert.equal(stage.stageState.reconnectStopped, true);
  assert.match(stage.errors.at(-1)!, /離開語音頻道/);
});

test("Activity Live2D 初始化期間 WebSocket 斷線仍會重新授權，且不重複初始化", async () => {
  const stage = loadStageScript({ live2dReady: false, tryInitLive2d: () => new Promise<void>(() => {}) });
  await stage.bootstrap();
  assert.equal(stage.live2dCalls, 1);
  assert.equal(stage.stageState.live2dInitializing, true);
  stage.sockets.at(-1).handlers.close({ code: 1006 });
  await stage.runReconnect();
  assert.equal(stage.fetchCount, 2, "重連計時器觸發時不可被 authenticating 吞掉");
  assert.equal(stage.sockets.length, 2);
  assert.equal(stage.live2dCalls, 1, "Live2D 初始化進行中不可重複啟動");
});

test("Activity 同版本續期沿用模型，改版、換入口及啟停時先重載再接收新事件", async () => {
  const a = { enabled: true, entryFile: "a.model3.json", revision: "v1" };
  const disabled = { enabled: false };
  for (const [first, next] of [
    [a, { ...a, revision: "v2" }],
    [{ enabled: true, entryFile: "a.model3.json" }, { enabled: true, entryFile: "b.model3.json" }],
    [a, disabled], [disabled, a],
  ] as const) {
    let model: object = first;
    const stage = loadStageScript({ fetch: async () => ({ ok: true,
      json: async () => ({ access_token: "oauth-test", wsToken: "stage", model }) }) });
    await stage.bootstrap();
    stage.sockets.at(-1).handlers.close({ code: 4001 });
    await stage.runReconnect();
    assert.equal(stage.reloads, 0);
    assert.equal(stage.sockets.length, 2);
    model = next;
    stage.sockets.at(-1).handlers.close({ code: 1006 });
    await stage.runReconnect();
    assert.equal(stage.reloads, 1);
    assert.equal(stage.sockets.length, 2, "舊畫面不應連到新模型的 WebSocket");
    assert.equal(stage.pendingReconnects().length, 0);
  }
});

test("Activity 在舊模型初始化尚未完成時換模，也會重載頁面", async () => {
  let revision = "v1";
  const stage = loadStageScript({
    live2dReady: false,
    tryInitLive2d: () => new Promise<void>(() => {}),
    fetch: async () => ({ ok: true, json: async () => ({
      access_token: "oauth-test", wsToken: "stage", model: { enabled: true, entryFile: "actor.model3.json", revision },
    }) }),
  });
  await stage.bootstrap();
  assert.equal(stage.stageState.live2dInitializing, true);
  revision = "v2";
  stage.sockets[0].handlers.close({ code: 1006 });
  await stage.runReconnect();
  assert.equal(stage.reloads, 1);
  assert.equal(stage.live2dCalls, 1);
  assert.equal(stage.sockets.length, 1);
});

test("Activity 重新授權回 403 立即停止；5xx 指數退避且 8 次後停止", async () => {
  let status = 200;
  const fetchImpl = async () => status === 200
    ? { ok: true, status, json: async () => ({ access_token: "oauth-test", wsToken: "stage" }) }
    : { ok: false, status, json: async () => ({ error: "HTTP " + status }) };
  const forbidden = loadStageScript({ fetch: fetchImpl });
  await forbidden.bootstrap();
  status = 403;
  forbidden.sockets.at(-1).handlers.close({ code: 1006 });
  await forbidden.runReconnect();
  assert.equal(forbidden.stageState.reconnectStopped, true);
  assert.equal(forbidden.pendingReconnects().length, 0);
  assert.match(forbidden.errors.at(-1)!, /無法觀看此語音房的舞台/);

  status = 200;
  const failing = loadStageScript({ fetch: fetchImpl });
  await failing.bootstrap();
  status = 503;
  failing.sockets.at(-1).handlers.close({ code: 1006 });
  await failing.runReconnect();
  const delays: number[] = [];
  while (failing.pendingReconnects().length > 0) {
    delays.push(failing.pendingReconnects()[0].ms);
    await failing.runReconnect();
  }
  assert.deepEqual(delays, [2500, 5000, 10000, 20000, 40000, 60000, 60000]);
  assert.equal(failing.fetchCount, 9, "首次成功 + 8 次失敗後停止");
  assert.equal(failing.stageState.reconnectStopped, true);
  assert.match(failing.errors.at(-1)!, /舞台連線失敗，請關閉活動後重新開啟/);
});

test("sanitizeOriginForLog 只保留 scheme://host[:port]、去除控制字元並截斷", () => {
  assert.equal(sanitizeOriginForLog("https://user:pw@Evil.example:8443/p?token=abc#x"), "https://evil.example:8443");
  assert.equal(sanitizeOriginForLog("https://evil.example\r\n[activity] 偽造"), "（無法解析）");
  assert.equal(sanitizeOriginForLog("https://evil.\x07example"), "https://evil.example");
  assert.equal(sanitizeOriginForLog(undefined), "（缺少）");
  assert.equal(sanitizeOriginForLog("null"), "null");
  const long = sanitizeOriginForLog("https://" + "a".repeat(300) + ".example");
  assert.equal(long.length, 100);
  assert.ok(!/[\x00-\x1f\x7f]/.test(long));
});

test("Origin／Sec-Fetch-Site 拒絕時記錄繁中警告、不含 token／Cookie／query 且每類限流", async () => {
  const dir = makeTempModelDir();
  const logs: string[] = [];
  const { server, hub } = makeServer({ modelCatalog: loadActivityModelCatalog(dir), onLog: (m: string) => logs.push(m) });
  try {
    await server.start();
    const token = roomToken();
    const url = `ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(token)}&secret=q1`;
    const evil = "https://evil.example/path?leak=query-secret";
    assert.equal((await tryConnect(url, { origin: evil, headers: { Cookie: "c=cookie-secret" } })).status, 403);
    assert.equal((await tryConnect(url, { origin: "https://other.example" })).status, 403);
    const cookie = { Cookie: `dafeiyu_activity_session=${token}` };
    const get = (headers: Record<string, string>) => fetch(`${server.url}/assets/model/dafeiyu.moc3?x=query-secret`, { headers });
    assert.equal((await get({ ...cookie, "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await get({ ...cookie, "Sec-Fetch-Site": "cross-site" })).status, 403);

    const wsLogs = logs.filter((m) => m.includes("WebSocket"));
    const assetLogs = logs.filter((m) => m.includes("模型資產"));
    assert.equal(wsLogs.length, 1, "WebSocket 拒絕日誌 60 秒內只記一次");
    assert.equal(assetLogs.length, 1, "資產拒絕日誌 60 秒內只記一次");
    assert.match(wsLogs[0], /警告/);
    assert.match(wsLogs[0], /Origin=https:\/\/evil\.example /);
    assert.match(assetLogs[0], /Sec-Fetch-Site=cross-site/);
    for (const line of logs) {
      for (const secret of [token, "cookie-secret", "query-secret", "q1", "/path", "dafeiyu_activity_session"]) {
        assert.ok(!line.includes(secret), `日誌不可包含 ${secret}`);
      }
    }
  } finally {
    await server.stop();
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
