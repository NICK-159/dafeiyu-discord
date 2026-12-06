import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MessageFlags } from "discord.js";
import type { Replier } from "../src/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord.js";
import { generateTestTonePcm } from "../src/voice.js";
import {
  VtsAdapter,
  computeMouthOpenFromPcm,
  createLive2dExpressionTool,
  type VtsSocketLike,
} from "../src/vts.js";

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
        expressions: { 開心: "smile.exp3.json" },
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    vts1.start();
    await new Promise((r) => setTimeout(r, 30));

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
        expressions: {},
      },
      socketFactory: makeSocket,
      onLog: () => undefined,
    });
    vts2.start();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(vts2.getStatus().authenticated, true);
    assert.ok(!sockets[1]!.sent.some((m) => m.messageType === "AuthenticationTokenRequest"));
    vts2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("handleSlashCommand 處理 /live2d 狀態、嘴型測試、表情切換與重設（強制 Ephemeral）", async () => {
  const allowed = new Set(["111111111111111111"]);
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
  assert.deepEqual(def.vts.expressions, {});

  const custom = loadAppConfig({
    ...BASE_ENV,
    VTS_ENABLED: "true",
    VTS_WS_URL: "ws://127.0.0.1:8002",
    VTS_IDLE_MOTION: "false",
    VTS_LIPSYNC_GAIN: "4.5",
    VTS_EXPRESSIONS: "開心=smile.exp3.json, 生氣=angry.exp3.json",
  });
  assert.equal(custom.vts.enabled, true);
  assert.equal(custom.vts.wsUrl, "ws://127.0.0.1:8002");
  assert.equal(custom.vts.idleMotion, false);
  assert.equal(custom.vts.lipSyncGain, 4.5);
  assert.deepEqual(custom.vts.expressions, { 開心: "smile.exp3.json", 生氣: "angry.exp3.json" });

  assert.throws(() => loadAppConfig({ ...BASE_ENV, VTS_WS_URL: "http://127.0.0.1:8001" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VTS_EXPRESSIONS: "無等號" }), ConfigError);
});
