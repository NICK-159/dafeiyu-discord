import { buildActions, selectActions } from "../src/live2d/actions.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { MessageFlags } from "discord.js";
import type { Replier } from "../src/core/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord/discord.js";
import { generateTestTonePcm } from "../src/voice/voice.js";
import {
  BUILTIN_VTS_GESTURES,
  VtsAdapter,
  computeGesturePose,
  computeMouthOpenFromPcm,
  createLive2dExpressionTool,
  parseAndStripLive2dTags,
  resolveBuiltinGesture,
  type VtsSocketLike,
} from "../src/live2d/vts.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

const dummyReplier: Replier = {
  async reply() {
    return "ok";
  },
  resetChannel() {
    // noop
  },
};

class FakeVtsSocket implements VtsSocketLike {
  readyState = 0;
  readonly sent: Array<{ requestID: string; messageType: string; data?: Record<string, unknown> }> = [];
  private readonly listeners = new Map<string, Array<(arg?: unknown) => void>>();
  private readonly responder: (msg: {
    requestID: string;
    messageType: string;
    data?: Record<string, unknown>;
  }) => Record<string, unknown> | null;

  constructor(
    responder: (msg: {
      requestID: string;
      messageType: string;
      data?: Record<string, unknown>;
    }) => Record<string, unknown> | null,
  ) {
    this.responder = responder;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }

  addEventListener(type: string, listener: (arg?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, arg?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(arg);
    }
  }

  send(raw: string): void {
    const msg = JSON.parse(raw) as {
      requestID: string;
      messageType: string;
      data?: Record<string, unknown>;
    };
    this.sent.push(msg);
    const reply = this.responder(msg);
    if (reply) {
      queueMicrotask(() => {
        this.emit("message", {
          data: JSON.stringify({
            apiName: "VTubeStudioPublicAPI",
            apiVersion: "1.0",
            requestID: msg.requestID,
            ...reply,
          }),
        });
      });
    }
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

/** 輪詢到條件成立為止。固定睡幾十毫秒在 CPU 忙碌時不夠：讀寫 token 檔與計時器都會延後。 */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`一直沒等到：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 認證完成後的模型同步全在 microtask 內跑完，所以計時器看到已認證時，同步也已結束。 */
async function startAndSync(vts: VtsAdapter): Promise<void> {
  vts.start();
  await until(() => vts.getStatus().authenticated, "VTS 認證");
}

test("computeMouthOpenFromPcm 靜音歸零、有聲音映射到 0～1", () => {
  const silent = Buffer.alloc(4800 * 4);
  assert.equal(computeMouthOpenFromPcm(silent), 0);

  const soft = generateTestTonePcm(100, 0.08);
  const loud = generateTestTonePcm(100, 0.35);
  const softVal = computeMouthOpenFromPcm(soft, 3.5);
  const loudVal = computeMouthOpenFromPcm(loud, 3.5);
  assert.ok(softVal > 0 && softVal < loudVal && loudVal <= 1);
});

test("VtsAdapter 完成首次取 Token、重連免授權、PCM 嘴型驅動與停止歸零", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-vts-"));
  const tokenPath = path.join(dir, "vts-token.txt");
  const sockets: FakeVtsSocket[] = [];
  const savedToken = "vts-token-abc-123";

  const makeSocket = (): FakeVtsSocket => {
    const sock = new FakeVtsSocket((msg) => {
      if (msg.messageType === "AuthenticationTokenRequest") {
        return { messageType: "AuthenticationTokenResponse", data: { authenticationToken: savedToken } };
      }
      if (msg.messageType === "AuthenticationRequest") {
        return {
          messageType: "AuthenticationResponse",
          data: { authenticated: msg.data?.authenticationToken === savedToken },
        };
      }
      if (msg.messageType === "ExpressionStateRequest") {
        return {
          messageType: "ExpressionStateResponse",
          data: { expressions: [{ name: "開心", file: "smile.exp3.json", active: false }] },
        };
      }
      if (msg.messageType === "HotkeysInCurrentModelRequest") {
        return {
          messageType: "HotkeysInCurrentModelResponse",
          data: { availableHotkeys: [] },
        };
      }
      return { messageType: `${msg.messageType}Response`, data: {} };
    });
    sockets.push(sock);
    return sock;
  };

  try {
    // 1. 首次啟動：請求新 token 並寫入檔案
    const vts1 = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 3.5,
        expressionAutoResetMs: 0,
        autoDiscover: false,
        excludeActions: [],
        expressions: { 開心: "smile.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(vts1);

    assert.equal(vts1.getStatus().authenticated, true);
    assert.equal((await readFile(tokenPath, "utf8")).trim(), savedToken);

    // 驅動嘴型後立即停止，確認送出大於 0 的張嘴值與最後歸零閉合
    vts1.startLipSyncForPcm(generateTestTonePcm(400, 0.3));
    await new Promise((r) => setTimeout(r, 20));
    vts1.stopLipSync();

    const mouthValues = sockets[0]!.sent
      .filter((m) => m.messageType === "InjectParameterDataRequest")
      .flatMap((m) => (m.data?.parameterValues as Array<{ id: string; value: number }>) ?? [])
      .filter((p) => p.id === "MouthOpen")
      .map((p) => p.value);
    assert.ok(mouthValues.some((v) => v > 0.1), "應送出張嘴數值");
    assert.equal(mouthValues[mouthValues.length - 1], 0, "停止後嘴型應歸零閉合");

    // 表情查詢與工具呼叫切換
    const exprs = await vts1.listExpressions();
    assert.equal(exprs[0]?.file, "smile.exp3.json");
    const tool = createLive2dExpressionTool(vts1, { 開心: "smile.exp3.json" });
    assert.ok(tool);
    const toolRes = await tool.execute({ expression: "開心" });
    assert.match(toolRes, /切換為「開心」/);
    assert.ok(
      sockets[0]!.sent.some(
        (m) =>
          m.messageType === "ExpressionActivationRequest" &&
          m.data?.expressionFile === "smile.exp3.json" &&
          m.data?.active === true,
      ),
    );
    vts1.close();

    // 2. 第二次啟動：直接用已存 token 認證，不應再送 AuthenticationTokenRequest
    const vts2 = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 3.5,
        expressionAutoResetMs: 0,
        autoDiscover: true,
        excludeActions: [],
        expressions: {},
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(vts2);
    assert.equal(vts2.getStatus().authenticated, true);
    assert.ok(!sockets[1]!.sent.some((m) => m.messageType === "AuthenticationTokenRequest"));
    vts2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("handleSlashCommand 處理 /live2d 狀態、嘴型測試、表情切換與重設（強制 Ephemeral）", async () => {
  const allowed = { mode: "whitelist" as const, channels: new Set(["111111111111111111"]) };
  const replies: Array<{ content: string; ephemeral: boolean }> = [];
  let mouthed = false;
  let resetDone = false;
  let lastExpr = "";

  const fakeVts = {
    getStatus: () => ({
      enabled: true,
      connected: true,
      authenticated: true,
      wsUrl: "ws://127.0.0.1:8001",
      mouthOpen: 0,
      activeExpressions: [],
    }),
    listExpressions: async () => [{ name: "開心", file: "smile.exp3.json", active: false }],
    pulseMouthTest: async () => {
      mouthed = true;
      return true;
    },
    setExpression: async (name: string) => {
      lastExpr = name;
      return { file: "smile.exp3.json", active: true };
    },
    resetExpressions: async () => {
      resetDone = true;
      return 1;
    },
  };

  const makeInteraction = (opts: Record<string, string | null> = {}): SlashCommandInteraction => ({
    commandName: "live2d",
    guildId: "g1",
    channelId: "111111111111111111",
    userId: "u1",
    getStringOption: (name) => opts[name] ?? null,
    reply: async (payload) => {
      replies.push({ content: payload.content, ephemeral: payload.flags === MessageFlags.Ephemeral });
    },
  });

  await handleSlashCommand(makeInteraction(), allowed, dummyReplier, { vts: fakeVts });
  assert.match(replies[0]?.content ?? "", /已連線認證/);
  assert.match(replies[0]?.content ?? "", /smile\.exp3\.json/);

  await handleSlashCommand(makeInteraction({ 操作: "mouth" }), allowed, dummyReplier, { vts: fakeVts });
  assert.equal(mouthed, true);

  await handleSlashCommand(makeInteraction({ 表情: "開心" }), allowed, dummyReplier, { vts: fakeVts });
  assert.equal(lastExpr, "開心");

  await handleSlashCommand(makeInteraction({ 操作: "reset" }), allowed, dummyReplier, { vts: fakeVts });
  assert.equal(resetDone, true);
  assert.ok(replies.every((r) => r.ephemeral));
});

test("loadAppConfig 驗證 VTube Studio 設定", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.vts.enabled, false);
  assert.equal(def.vts.wsUrl, "ws://127.0.0.1:8001");
  assert.equal(def.vts.idleMotion, true);
  assert.equal(def.vts.lipSyncGain, 7.5);
  assert.equal(def.vts.expressionAutoResetMs, 18000);
  assert.equal(def.vts.autoDiscover, true);
  assert.deepEqual(def.vts.excludeActions, []);
  assert.deepEqual(def.vts.expressions, {});

  const custom = loadAppConfig({
    ...BASE_ENV,
    VTS_ENABLED: "true",
    VTS_WS_URL: "ws://127.0.0.1:8002",
    VTS_IDLE_MOTION: "false",
    VTS_LIPSYNC_GAIN: "4.5",
    VTS_EXPRESSION_AUTO_RESET_MS: "0",
    VTS_AUTO_DISCOVER: "false",
    VTS_EXCLUDE_ACTIONS: "脫鞋, 體型",
    VTS_EXPRESSIONS: "開心=smile.exp3.json, 生氣=angry.exp3.json",
  });
  assert.equal(custom.vts.enabled, true);
  assert.equal(custom.vts.wsUrl, "ws://127.0.0.1:8002");
  assert.equal(custom.vts.idleMotion, false);
  assert.equal(custom.vts.lipSyncGain, 4.5);
  assert.equal(custom.vts.expressionAutoResetMs, 0);
  assert.equal(custom.vts.autoDiscover, false);
  assert.deepEqual(custom.vts.excludeActions, ["脫鞋", "體型"]);
  assert.deepEqual(custom.vts.expressions, { 開心: "smile.exp3.json", 生氣: "angry.exp3.json" });

  assert.throws(() => loadAppConfig({ ...BASE_ENV, VTS_WS_URL: "http://127.0.0.1:8001" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VTS_EXPRESSIONS: "無等號" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VTS_EXPRESSION_AUTO_RESET_MS: "-1" }), ConfigError);
});

test("parseAndStripLive2dTags 擷取並剝除半形與全形冒號標籤，保留乾淨正文", () => {
  assert.deepEqual(parseAndStripLive2dTags("普通回覆不動"), { text: "普通回覆不動", directives: [] });
  assert.deepEqual(parseAndStripLive2dTags("[live2d:臉紅] 哪有，才沒有！"), {
    text: "哪有，才沒有！",
    directives: ["臉紅"],
  });
  assert.deepEqual(parseAndStripLive2dTags("[LIVE2D：揮手]\n早安呀！[live2d:reset]"), {
    text: "早安呀！",
    directives: ["揮手", "reset"],
  });
  assert.deepEqual(parseAndStripLive2dTags("[live2d:生氣]"), { text: "", directives: ["生氣"] });
  assert.deepEqual(parseAndStripLive2dTags("[live2d:臉紅,害羞] 才沒有！"), {
    text: "才沒有！",
    directives: ["臉紅", "害羞"],
  });
  assert.deepEqual(parseAndStripLive2dTags("[live2d：黑臉、搖頭] 最好是啦"), {
    text: "最好是啦",
    directives: ["黑臉", "搖頭"],
  });
});

test("內建 6 種真人肢體動作支援繁簡與英文別名，並於時長結束後自然歸零", () => {
  assert.equal(resolveBuiltinGesture("點頭"), "點頭");
  assert.equal(resolveBuiltinGesture("点头"), "點頭");
  assert.equal(resolveBuiltinGesture("shake"), "搖頭");
  assert.equal(resolveBuiltinGesture("lean_in"), "湊近");
  assert.equal(resolveBuiltinGesture("不存在動作"), null);

  for (const gesture of BUILTIN_VTS_GESTURES) {
    const mid = computeGesturePose(gesture, 0.35, 1);
    assert.ok(mid, `${gesture} 動作進行中應有姿勢偏移`);
    const magnitude =
      Math.abs(mid.angleX) +
      Math.abs(mid.angleY) +
      Math.abs(mid.angleZ) +
      Math.abs(mid.posX) +
      Math.abs(mid.posY) +
      Math.abs(mid.posZ);
    assert.ok(magnitude > 0.5, `${gesture} 動作偏移幅度過小`);
    assert.equal(computeGesturePose(gesture, 10, 1), null, `${gesture} 超時後應結束動作`);
  }
});

test("VtsAdapter 30 FPS 虛擬鏡頭迴圈輸出完整追蹤軸，且白名單模式下仍允許組合內建肢體動作", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-vts-motion-"));
  const tokenPath = path.join(dir, "vts-token.txt");
  const sockets: FakeVtsSocket[] = [];
  const makeSocket = (): FakeVtsSocket => {
    const sock = new FakeVtsSocket((msg) => {
      if (msg.messageType === "AuthenticationTokenRequest") {
        return { messageType: "AuthenticationTokenResponse", data: { authenticationToken: "tok" } };
      }
      if (msg.messageType === "AuthenticationRequest") {
        return { messageType: "AuthenticationResponse", data: { authenticated: true } };
      }
      if (msg.messageType === "ExpressionStateRequest") {
        return {
          messageType: "ExpressionStateResponse",
          data: { expressions: [{ name: "脸红", file: "脸红.exp3.json", active: false }] },
        };
      }
      if (msg.messageType === "HotkeysInCurrentModelRequest") {
        return { messageType: "HotkeysInCurrentModelResponse", data: { availableHotkeys: [] } };
      }
      return { messageType: `${msg.messageType}Response`, data: {} };
    });
    sockets.push(sock);
    return sock;
  };

  try {
    const vts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: true,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 0,
        autoDiscover: false,
        excludeActions: [],
        expressions: { 臉紅: "脸红.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(vts);

    // 白名單模式仍應將 6 種內建肢體動作、reset 與目前表情納入系統提示詞
    const prompt = vts.getPromptCapabilitySection();
    assert.ok(prompt);
    assert.match(prompt, /可用表情與道具：臉紅、reset（恢復預設）/);
    assert.match(prompt, /可用肢體動作：點頭、搖頭、歪頭、湊近、嚇一跳、害羞/);
    assert.match(prompt, /目前表情：預設/);

    // 切換思考狀態並同時執行「表情＋動作」複合指令
    vts.setActivityState("thinking");
    assert.equal(await vts.applyDirectives(["臉紅", "搖頭"]), true);
    assert.match(vts.getPromptCapabilitySection() ?? "", /目前表情：臉紅/);
    // 快取友善配置：能力說明不含會變動的「目前表情」，切換表情前後逐位元相同；狀態另由 getPromptStateSection 提供
    const stableSection = vts.getPromptCapabilitySection({ includeState: false }) ?? "";
    assert.ok(!stableSection.includes("目前表情"));
    assert.equal(stableSection, prompt.replace(/\n- 目前表情：預設$/, ""));
    assert.equal(vts.getPromptStateSection(), "## Live2D 目前狀態\n- 目前表情：臉紅");
    await until(
      () => sockets[0]!.sent.some((m) => m.messageType === "InjectParameterDataRequest"
        && JSON.stringify(m.data).includes("FaceAngleX")),
      "30 FPS 影格",
    );

    const paramIds = new Set(
      sockets[0]!.sent
        .filter((m) => m.messageType === "InjectParameterDataRequest")
        .flatMap((m) => ((m.data?.parameterValues as Array<{ id: string }>) ?? []).map((p) => p.id)),
    );
    for (const expectedId of [
      "FaceAngleX",
      "FaceAngleY",
      "FaceAngleZ",
      "FacePositionX",
      "FacePositionY",
      "FacePositionZ",
      "EyeRightX",
      "EyeRightY",
      "Brows",
      "MouthOpen",
    ]) {
      assert.ok(paramIds.has(expectedId), `30 FPS 影格應包含 ${expectedId}`);
    }
    assert.ok(
      sockets[0]!.sent.some(
        (m) => m.messageType === "ExpressionActivationRequest" && m.data?.expressionFile === "脸红.exp3.json",
      ),
    );
    vts.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resetExpressions 會清除 VTS 重啟殘留的白名單表情，但不動未列白名單的服裝配件", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-vts-reset-"));
  const tokenPath = path.join(dir, "vts-token.txt");
  const sockets: FakeVtsSocket[] = [];
  const makeSocket = (): FakeVtsSocket => {
    const sock = new FakeVtsSocket((msg) => {
      if (msg.messageType === "AuthenticationTokenRequest") {
        return { messageType: "AuthenticationTokenResponse", data: { authenticationToken: "tok" } };
      }
      if (msg.messageType === "AuthenticationRequest") {
        return { messageType: "AuthenticationResponse", data: { authenticated: true } };
      }
      if (msg.messageType === "ExpressionStateRequest") {
        return {
          messageType: "ExpressionStateResponse",
          data: {
            expressions: [
              { name: "脸红", file: "脸红.exp3.json", active: true },
              { name: "帽子", file: "帽子.exp3.json", active: true },
            ],
          },
        };
      }
      if (msg.messageType === "HotkeysInCurrentModelRequest") {
        return { messageType: "HotkeysInCurrentModelResponse", data: { availableHotkeys: [] } };
      }
      return { messageType: `${msg.messageType}Response`, data: {} };
    });
    sockets.push(sock);
    return sock;
  };

  try {
    const vts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 0,
        autoDiscover: false,
        excludeActions: [],
        expressions: { 臉紅: "脸红.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(vts);

    // 連線完成時應自動清除 VTS 上前次異常殘留的白名單表情「脸红」，但保留非白名單配件「帽子」
    const deactivated = sockets[0]!.sent
      .filter((m) => m.messageType === "ExpressionActivationRequest" && m.data?.active === false)
      .map((m) => m.data?.expressionFile);
    assert.deepEqual(deactivated, ["脸红.exp3.json"]);

    // 切換表情後執行 shutdown()，關閉前應主動先重設表情再斷線
    await vts.setExpression("臉紅", true);
    await vts.shutdown();
    const afterShutdownOff = sockets[0]!.sent.filter(
      (m) =>
        m.messageType === "ExpressionActivationRequest" &&
        m.data?.expressionFile === "脸红.exp3.json" &&
        m.data?.active === false,
    );
    assert.ok(afterShutdownOff.length >= 2, "shutdown() 應在關閉連線前主動關閉啟用中表情");
    assert.equal(vts.getStatus().connected, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("VtsAdapter 自動同步表情與快捷鍵動作、支援繁簡對應、白名單隔離與自動恢復", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-vts-cap-"));
  const tokenPath = path.join(dir, "vts-token.txt");
  const sockets: FakeVtsSocket[] = [];
  const makeSocket = (): FakeVtsSocket => {
    const sock = new FakeVtsSocket((msg) => {
      if (msg.messageType === "AuthenticationTokenRequest") {
        return { messageType: "AuthenticationTokenResponse", data: { authenticationToken: "tok" } };
      }
      if (msg.messageType === "AuthenticationRequest") {
        return { messageType: "AuthenticationResponse", data: { authenticated: true } };
      }
      if (msg.messageType === "ExpressionStateRequest") {
        return {
          messageType: "ExpressionStateResponse",
          data: {
            expressions: [
              { name: "脸红", file: "脸红.exp3.json", active: false },
              { name: "黑脸", file: "黑脸.exp3.json", active: false },
            ],
          },
        };
      }
      if (msg.messageType === "HotkeysInCurrentModelRequest") {
        return {
          messageType: "HotkeysInCurrentModelResponse",
          data: {
            availableHotkeys: [
              { hotkeyID: "hk_dup", name: "脸红", type: "ToggleExpression", file: "脸红.exp3.json" },
              { hotkeyID: "hk_wave", name: "挥手", type: "TriggerAnimation", file: "wave.motion3.json" },
            ],
          },
        };
      }
      return { messageType: `${msg.messageType}Response`, data: {} };
    });
    sockets.push(sock);
    return sock;
  };

  try {
    // 1. 自動探索模式（含黑名單排除與預設開啟服裝保護）＋ 40ms 自動恢復
    const autoVts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 40,
        autoDiscover: true,
        excludeActions: ["脫鞋"],
        expressions: {},
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    assert.equal(autoVts.getPromptCapabilitySection(), undefined, "未連線時不應注入提示詞");
    await startAndSync(autoVts);

    const promptSection = autoVts.getPromptCapabilitySection();
    assert.ok(promptSection);
    assert.match(promptSection, /可用表情與道具：臉紅、黑臉/);
    assert.match(promptSection, /可用模型動畫與操控：揮手/);

    // 以繁體名稱觸發簡體檔名表情，並於 40ms 後自動恢復預設
    assert.equal(await autoVts.applyDirective("臉紅"), true);
    assert.ok(
      sockets[0]!.sent.some(
        (m) =>
          m.messageType === "ExpressionActivationRequest" &&
          m.data?.expressionFile === "脸红.exp3.json" &&
          m.data?.active === true,
      ),
    );
    await until(
      () => sockets[0]!.sent.some((m) => m.messageType === "ExpressionActivationRequest" && m.data?.active === false),
      "表情自動恢復",
    );
    assert.ok(
      sockets[0]!.sent.some(
        (m) =>
          m.messageType === "ExpressionActivationRequest" &&
          m.data?.expressionFile === "脸红.exp3.json" &&
          m.data?.active === false,
      ),
      "表情應於設定時間後自動淡出恢復預設",
    );

    // 以繁體名稱觸發簡體動作快捷鍵
    assert.equal(await autoVts.applyDirective("揮手"), true);
    assert.ok(
      sockets[0]!.sent.some(
        (m) => m.messageType === "HotkeyTriggerRequest" && m.data?.hotkeyID === "hk_wave",
      ),
    );

    autoVts.close();
    assert.equal(autoVts.getPromptCapabilitySection(), undefined, "關閉後不應再注入提示詞");

    // 2. 嚴格白名單模式（autoDiscover: false）：只暴露白名單表情、不暴露快捷鍵且拒絕未列白名單指令
    const wlVts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 0,
        autoDiscover: false,
        excludeActions: [],
        expressions: { 害羞: "脸红.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(wlVts);
    const wlSection = wlVts.getPromptCapabilitySection();
    assert.ok(wlSection);
    assert.match(wlSection, /可用表情與道具：害羞/);
    assert.ok(!wlSection.includes("黑臉"));
    assert.ok(!wlSection.includes("揮手"));
    assert.equal(await wlVts.applyDirective("揮手"), false, "白名單模式不得觸發未授權動作");
    assert.equal(await wlVts.applyDirective("害羞"), true);
    wlVts.close();

    // 3. 自動探索模式合併別名＋排除黑名單＋同時組合表情與模型動畫
    const mergeVts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: false,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 0,
        autoDiscover: true,
        excludeActions: ["黑臉"],
        expressions: { 害羞: "脸红.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(mergeVts);
    const mergedSection = mergeVts.getPromptCapabilitySection();
    assert.ok(mergedSection);
    assert.match(mergedSection, /可用表情與道具：害羞、reset/);
    assert.ok(!mergedSection.includes("黑臉"), "黑名單項目不應出現在提示詞中");
    assert.match(mergedSection, /可用模型動畫與操控：揮手/);
    assert.equal(await mergeVts.applyDirective("黑臉"), false, "黑名單項目應禁止觸發");
    assert.equal(await mergeVts.applyDirectives(["害羞", "揮手"]), true);
    mergeVts.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("VtsAdapter 動態讀取 VTS InputParameterListRequest 上下限並以模型真實項目產生提示詞範例", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-vts-params-"));
  const tokenPath = path.join(dir, "vts-token.txt");
  await writeFile(tokenPath, "param-token", "utf8");

  const sockets: FakeVtsSocket[] = [];
  const makeSocket: VtsSocketFactory = () => {
    const sock = new FakeVtsSocket((msg) => {
      if (msg.messageType === "AuthenticationRequest") {
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: "AuthenticationResponse",
            data: { authenticated: true },
          }),
        });
      } else if (msg.messageType === "CurrentModelRequest") {
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: "CurrentModelResponse",
            data: { modelName: "星光貓娘" },
          }),
        });
      } else if (msg.messageType === "ExpressionStateRequest") {
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: "ExpressionStateResponse",
            data: {
              expressions: [{ name: "星眼", file: "star_eyes.exp3.json", active: false }],
            },
          }),
        });
      } else if (msg.messageType === "HotkeysInCurrentModelRequest") {
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: "HotkeysInCurrentModelResponse",
            data: {
              availableHotkeys: [
                { hotkeyID: "hk_spin", name: "轉圈", type: "TriggerAnimation", file: "spin.motion3.json" },
              ],
            },
          }),
        });
      } else if (msg.messageType === "InputParameterListRequest") {
        // 故意回傳較窄上限（FaceAngleX: -12..12、MouthOpen: 0..0.7）且刻意不含 VoiceVolume
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: "InputParameterListResponse",
            data: {
              defaultParameters: [
                { name: "FaceAngleX", min: -12, max: 12, defaultValue: 0, value: 0 },
                { name: "FaceAngleY", min: -10, max: 10, defaultValue: 0, value: 0 },
                { name: "FaceAngleZ", min: -10, max: 10, defaultValue: 0, value: 0 },
                { name: "FacePositionX", min: -3, max: 3, defaultValue: 0, value: 0 },
                { name: "FacePositionY", min: -3, max: 3, defaultValue: 0, value: 0 },
                { name: "FacePositionZ", min: -3, max: 3, defaultValue: 0, value: 0 },
                { name: "EyeRightX", min: -1, max: 1, defaultValue: 0, value: 0 },
                { name: "EyeRightY", min: -1, max: 1, defaultValue: 0, value: 0 },
                // 模擬真實 VTS：EyeOpenLeft/Right 與 Brows 的 defaultValue 常回傳 0（未追蹤基準）
                { name: "EyeOpenLeft", min: 0, max: 1, defaultValue: 0, value: 0 },
                { name: "EyeOpenRight", min: 0, max: 1, defaultValue: 0, value: 0 },
                { name: "Brows", min: 0, max: 1, defaultValue: 0, value: 0 },
                { name: "MouthOpen", min: 0, max: 0.7, defaultValue: 0, value: 0 },
                { name: "MouthSmile", min: 0, max: 1, defaultValue: 0.5, value: 0.5 },
              ],
              customParameters: [],
            },
          }),
        });
      } else if (
        msg.messageType === "InjectParameterDataRequest" ||
        msg.messageType === "EventSubscriptionRequest"
      ) {
        sock.emit("message", {
          data: JSON.stringify({
            requestID: msg.requestID,
            messageType: `${msg.messageType}Response`,
            data: {},
          }),
        });
      }
    });
    sockets.push(sock);
    queueMicrotask(() => sock.emit("open"));
    return sock;
  };

  try {
    const vts = new VtsAdapter({
      config: {
        enabled: true,
        wsUrl: "ws://127.0.0.1:8001",
        tokenPath,
        idleMotion: true,
        lipSyncGain: 7.5,
        expressionAutoResetMs: 0,
        autoDiscover: true,
        excludeActions: [],
        expressions: {},
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    await startAndSync(vts);

    // 1. 提示詞範例應完全從實際模型項目動態生成，不寫死特定模型名詞
    const section = vts.getPromptCapabilitySection();
    assert.ok(section);
    assert.match(section, /\[live2d:星眼,點頭\]/);
    assert.match(section, /\[live2d:轉圈,點頭\]/);
    assert.ok(!section.includes("臉紅"), "不應殘留寫死的臉紅範例");
    assert.ok(!section.includes("豎手指打開"), "不應殘留寫死的豎手指範例");

    // 2. 觸發大幅度搖頭並錄下送出的參數，驗證嚴格遵守 VTS 動態回報的上下限且不送未支援參數
    vts.triggerGesture("搖頭");
    await until(
      () => sockets[0]!.sent.filter((m) => m.messageType === "InjectParameterDataRequest").length > 2,
      "搖頭動作影格",
    );
    const injectedAfterSync = sockets[0]!.sent
      .filter((m) => m.messageType === "InjectParameterDataRequest")
      .slice(2);
    assert.ok(injectedAfterSync.length > 0);
    for (const frame of injectedAfterSync) {
      const vals = (frame.data?.parameterValues as Array<{ id: string; value: number }>) ?? [];
      assert.ok(!vals.some((v) => v.id === "VoiceVolume"), "VTS 未回報 VoiceVolume 時不應硬送");
      const angleX = vals.find((v) => v.id === "FaceAngleX");
      if (angleX) {
        assert.ok(angleX.value >= -12 && angleX.value <= 12, `FaceAngleX 超出動態上下限：${angleX.value}`);
      }
      const eyeL = vals.find((v) => v.id === "EyeOpenLeft");
      const eyeR = vals.find((v) => v.id === "EyeOpenRight");
      const brows = vals.find((v) => v.id === "Brows");
      if (eyeL) assert.equal(eyeL.value, 1, "即使 VTS defaultValue=0，平時也應張眼（1）而非瞇瞇眼");
      if (eyeR) assert.equal(eyeR.value, 1, "即使 VTS defaultValue=0，平時也應張眼（1）而非瞇瞇眼");
      if (brows) assert.ok(brows.value >= 0.4 && brows.value <= 0.65, `Brows 應維持中性高度附近，實得 ${brows.value}`);
    }

    // 3. 嘴型最大值受動態 MouthOpen max=0.7 限制
    vts.startLipSyncForPcm(generateTestTonePcm(300, 0.5));
    await new Promise((r) => setTimeout(r, 80));
    const mouthFrames = sockets[0]!.sent
      .filter((m) => m.messageType === "InjectParameterDataRequest")
      .flatMap((m) => (m.data?.parameterValues as Array<{ id: string; value: number }>) ?? [])
      .filter((v) => v.id === "MouthOpen");
    assert.ok(mouthFrames.every((v) => v.value <= 0.7), "MouthOpen 不應超過 VTS 動態回報的 max=0.7");

    vts.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("VTS 換模後以同一個打招呼行為解析新快捷鍵，禁用切換模型操作及舊快取", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "avatar-vts-"));
  let current = "alpha";
  let socket: FakeVtsSocket;
  const vts = new VtsAdapter({
    config: { enabled: true, wsUrl: "ws://127.0.0.1:8001", tokenPath: path.join(dir, "token"),
      idleMotion: true, lipSyncGain: 7.5, expressionAutoResetMs: 0, autoDiscover: true, excludeActions: [], expressions: {} },
    socketFactory: () => socket = new FakeVtsSocket(msg => {
      const type = msg.messageType;
      const data = type === "AuthenticationTokenRequest" ? { authenticationToken: "fake" }
        : type === "AuthenticationRequest" ? { authenticated: true }
        : type === "CurrentModelRequest" ? { modelName: current }
        : type === "HotkeysInCurrentModelRequest" ? { availableHotkeys: [
          { hotkeyID: current, name: "wave-" + current, type: "TriggerAnimation", file: "wave.motion3.json" },
          { hotkeyID: "switch", name: "換裝", type: "ChangeVTSModel", file: "" },
        ] }
        : type === "ExpressionStateRequest" ? { expressions: [
          { name: "臉紅", file: "blush.exp3.json", active: false },
        ] } : {};
      return { messageType: type.replace("Request", "Response"), data };
    }),
    onLog() {},
  });
  t.after(async () => { vts.close(); await rm(dir, { recursive: true, force: true }); });
  const lib = buildActions({ vts: { alpha: { greeting: "wave-alpha", 開心: "換裝" },
    beta: { 打招呼: "wave-beta" } } });
  assert.deepEqual(selectActions(lib, ["脸红", "nod", "亂填"]), ["點頭", "臉紅"]);
  assert.deepEqual(selectActions(lib, ["打招呼", "重設"]), ["reset"]);
  await startAndSync(vts);
  await vts.refreshCapabilities();
  assert.ok(await vts.perform("打招呼", lib, "臉紅"));
  assert.ok(socket!.sent.some(m => m.messageType === "ExpressionActivationRequest" && m.data?.active));
  await vts.perform("開心", lib);
  current = "beta";
  socket!.emit("message", { data: JSON.stringify({ messageType: "ModelLoadedEvent",
    data: { modelName: current, modelLoaded: true } }) });
  await vts.refreshCapabilities();
  await vts.perform("打招呼", lib);
  current = "unsupported";
  socket!.emit("message", { data: JSON.stringify({ messageType: "ModelLoadedEvent",
    data: { modelName: current, modelLoaded: true } }) });
  await vts.refreshCapabilities();
  assert.ok(await vts.perform("打招呼", lib));
  assert.deepEqual(socket!.sent.filter(m => m.messageType === "HotkeyTriggerRequest")
    .map(m => m.data?.hotkeyID), ["alpha", "beta"]);
});

/** 只延遲下一次指定請求，讓測試能在查詢與回應之間換模型。 */
async function switchingVts(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vts-switch-"));
  let model = "alpha";
  let delay = "";
  let pending: (() => void) | undefined;
  let socket!: FakeVtsSocket;
  const vts = new VtsAdapter({
    config: {
      enabled: true, wsUrl: "ws://127.0.0.1:8001", tokenPath: path.join(dir, "token"),
      idleMotion: false, lipSyncGain: 7.5, expressionAutoResetMs: 0, autoDiscover: false,
      excludeActions: [], expressions: { happy: "smile.exp3.json", betaFace: "grin.exp3.json" },
    },
    socketFactory: () => socket = new FakeVtsSocket(({ messageType, requestID }) => {
      const data = messageType === "AuthenticationTokenRequest" ? { authenticationToken: "fake" }
        : messageType === "AuthenticationRequest" ? { authenticated: true }
        : messageType === "CurrentModelRequest" ? { modelName: model }
        : messageType === "ExpressionStateRequest" ? { expressions: [] }
        : messageType === "InputParameterListRequest" ? { defaultParameters: [
          { name: model === "alpha" ? "MouthOpen" : "VoiceVolume", min: 0, max: 1 },
        ] } : {};
      const reply = { requestID, messageType: messageType.replace("Request", "Response"), data };
      if (messageType !== delay) return reply;
      delay = "";
      pending = () => socket.emit("message", { data: JSON.stringify(reply) });
      return null;
    }),
    onLog() {},
  });
  t.after(async () => { vts.close(); await rm(dir, { recursive: true, force: true }); });
  await startAndSync(vts);
  return {
    vts, socket,
    delayNext(type: string) { delay = type; },
    release() {
      assert.ok(pending, "應有待回應的請求");
      pending();
      pending = undefined;
    },
    switchModel(name: string) {
      model = name;
      socket.emit("message", { data: JSON.stringify({ messageType: "ModelLoadedEvent",
        data: { modelName: name, modelLoaded: true } }) });
    },
  };
}

test("嚴格白名單能將通用行為還原為英文別名，換模優先使用新模型指定的別名", async t => {
  const { vts, switchModel } = await switchingVts(t);
  const lib = buildActions({ vts: { beta: { 開心: "betaFace" } } });
  const name = selectActions(lib, ["happy"])[0]!;
  assert.equal(name, "開心");
  await vts.perform(name, lib);
  assert.deepEqual(vts.getStatus().activeExpressions, ["smile.exp3.json"]);
  switchModel("beta");
  await vts.refreshCapabilities();
  await vts.perform(name, lib);
  assert.deepEqual(vts.getStatus().activeExpressions, ["grin.exp3.json"]);
});

test("舊表情的啟用、查詢與停用回應延遲到換模之後，不可修改或繼續操作新模型", async t => {
  const { vts, socket, switchModel, delayNext, release } = await switchingVts(t);
  delayNext("ExpressionActivationRequest");
  const opening = vts.setExpression("smile.exp3.json");
  switchModel("beta");
  await vts.refreshCapabilities();
  release();
  await assert.rejects(opening, /模型已變更/);
  assert.deepEqual(vts.getStatus().activeExpressions, []);

  await vts.setExpression("grin.exp3.json");
  delayNext("ExpressionStateRequest");
  const resetting = vts.resetExpressions();
  switchModel("alpha");
  await vts.refreshCapabilities();
  release();
  assert.equal(await resetting, 0);
  const deactivations = () => socket.sent.filter(m => m.messageType === "ExpressionActivationRequest"
    && m.data?.active === false);
  assert.equal(deactivations().length, 0);

  await vts.setExpression("smile.exp3.json");
  await vts.setExpression("grin.exp3.json");
  delayNext("ExpressionActivationRequest");
  const closing = vts.resetExpressions();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(deactivations().length, 1);
  switchModel("beta");
  await vts.refreshCapabilities();
  await vts.setExpression("smile.exp3.json");
  release();
  await closing;
  assert.equal(deactivations().length, 1);
  assert.deepEqual(vts.getStatus().activeExpressions, ["smile.exp3.json"]);
});

test("VTS 換模等待輸入參數時暫停注入，同步完成後只發送新模型支援的參數", async t => {
  const { vts, socket, switchModel, delayNext, release } = await switchingVts(t);
  const sent = () => socket.sent.filter(m => m.messageType === "InjectParameterDataRequest");
  const count = sent().length;
  delayNext("InputParameterListRequest");
  switchModel("beta");
  vts.stopLipSync();
  assert.equal(sent().length, count);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  vts.stopLipSync();
  assert.ok(sent().length > count);
  for (const msg of sent().slice(count)) {
    assert.deepEqual(msg.data?.parameterValues, [{ id: "VoiceVolume", value: 0 }]);
  }
});
