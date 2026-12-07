import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { OverlayServer, renderOverlayHtml } from "../src/live2d/overlay.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

test("renderOverlayHtml 使用透明背景、支援 scale/font/width 網址縮放且僅用 textContent 防 XSS", () => {
  const html = renderOverlayHtml(5000);
  assert.match(html, /background:\s*transparent/);
  assert.match(html, /textContent/);
  assert.equal(html.includes("innerHTML"), false);
  assert.match(html, /FADE_MS = 5000/);
  assert.match(html, /params\.get\("scale"\)/);
  assert.match(html, /params\.get\("font"\)/);
  assert.match(html, /params\.get\("width"\)/);
});

test("OverlayServer 提供 /、/health 與 SSE /events 即時字幕推播", async () => {
  const overlay = new OverlayServer({
    host: "127.0.0.1",
    port: 0,
    fadeMs: 4000,
    onLog: () => undefined,
  });
  await overlay.start();
  try {
    const htmlRes = await fetch(`${overlay.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await htmlRes.text(), /大肥魚 OBS 即時字幕/);

    const healthRes = await fetch(`${overlay.url}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; state: string };
    assert.equal(health.ok, true);
    assert.equal(health.state, "idle");

    const controller = new AbortController();
    const sseRes = await fetch(`${overlay.url}/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // 第一筆為初始快照
    const first = await reader.read();
    const firstText = decoder.decode(first.value);
    assert.match(firstText, /"state":"idle"/);

    // 推播說話字幕
    overlay.update({
      state: "speaking",
      speaker: "阿明",
      userText: "今天吃什麼",
      replyText: "隨便吃，別問我這條只吃資料的魚。",
    });
    const second = await reader.read();
    const secondText = decoder.decode(second.value);
    assert.match(secondText, /"state":"speaking"/);
    assert.match(secondText, /只吃資料的魚/);

    controller.abort();
    await reader.cancel().catch(() => undefined);
  } finally {
    await overlay.close();
  }
});

test("loadAppConfig 驗證 OBS 疊加層設定", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.overlay.enabled, false);
  assert.equal(def.overlay.host, "127.0.0.1");
  assert.equal(def.overlay.port, 3030);
  assert.equal(def.overlay.fadeMs, 6000);

  const custom = loadAppConfig({
    ...BASE_ENV,
    OVERLAY_ENABLED: "true",
    OVERLAY_HOST: "0.0.0.0",
    OVERLAY_PORT: "3080",
    OVERLAY_FADE_MS: "8000",
  });
  assert.equal(custom.overlay.enabled, true);
  assert.equal(custom.overlay.host, "0.0.0.0");
  assert.equal(custom.overlay.port, 3080);
  assert.equal(custom.overlay.fadeMs, 8000);

  assert.throws(() => loadAppConfig({ ...BASE_ENV, OVERLAY_PORT: "80" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, OVERLAY_FADE_MS: "500" }), ConfigError);
});
