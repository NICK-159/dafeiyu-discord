import assert from "node:assert/strict";
import test from "node:test";
import { ChatEngine, describeError } from "../src/core/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import {
  ChatCompletionsClient,
  LlmError,
  type ChatCompleter,
  type LlmMessage,
} from "../src/core/llm.js";
import {
  collectDiscordImages,
  detectImageMimeFromBytes,
  resolveImageMime,
} from "../src/core/vision.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

test("resolveImageMime 與 detectImageMimeFromBytes 正確判斷格式並拒收偽裝檔案", () => {
  assert.equal(resolveImageMime("image/png; charset=utf-8", "a.bin"), "image/png");
  assert.equal(resolveImageMime("image/jpg", "a.jpg"), "image/jpeg");
  assert.equal(resolveImageMime(null, "photo.WEBP"), "image/webp");
  assert.equal(resolveImageMime("image/svg+xml", "x.svg"), null);
  assert.equal(resolveImageMime("application/pdf", "doc.pdf"), null);

  assert.equal(detectImageMimeFromBytes(PNG_BYTES), "image/png");
  assert.equal(detectImageMimeFromBytes(JPEG_BYTES), "image/jpeg");
  assert.equal(detectImageMimeFromBytes(Buffer.from("<html>not an image</html>")), null);
});

test("collectDiscordImages 驗證來源白名單、大小、張數、檔頭，並合併被回覆訊息附圖", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/ok.png")) {
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.endsWith("/ref.jpg")) {
      return new Response(JPEG_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    if (url.endsWith("/fake.png")) {
      return new Response("hello world not png", { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response("not found", { status: 404 });
  };

  const result = await collectDiscordImages(
    [
      { url: "https://cdn.discordapp.com/attachments/1/ok.png", name: "ok.png", contentType: "image/png", size: 100 },
      { url: "https://evil.example.com/x.png", name: "evil.png", contentType: "image/png", size: 100 },
      { url: "https://cdn.discordapp.com/attachments/1/huge.png", name: "huge.png", contentType: "image/png", size: 10 * 1024 * 1024 },
      { url: "https://cdn.discordapp.com/attachments/1/fake.png", name: "fake.png", contentType: "image/png", size: 50 },
    ],
    [
      { url: "https://media.discordapp.net/attachments/1/ref.jpg", name: "ref.jpg", contentType: "image/jpeg", size: 100 },
      { url: "https://cdn.discordapp.com/attachments/1/extra.png", name: "extra.png", contentType: "image/png", size: 100 },
    ],
    {
      maxImages: 2,
      maxImageBytes: 5 * 1024 * 1024,
      downloadTimeoutMs: 5000,
    },
    mockFetch,
  );

  assert.equal(result.images.length, 2);
  assert.equal(result.images[0]?.mimeType, "image/png");
  assert.match(result.images[0]?.dataUrl ?? "", /^data:image\/png;base64,/);
  assert.equal(result.images[1]?.mimeType, "image/jpeg");
  assert.ok(result.notices.some((n) => n.includes("來源不受允許")));
  assert.ok(result.notices.some((n) => n.includes("超過 5 MB")));
  assert.ok(result.notices.some((n) => n.includes("不是有效的圖片檔")));
  assert.ok(result.notices.some((n) => n.includes("最多同時看 2 張圖")));
});

test("ChatEngine 直出多模態訊息，且歷史只留純文字標記不殘留 base64", async () => {
  const sentBatches: Array<readonly LlmMessage[]> = [];
  const completer: ChatCompleter = {
    async complete(messages) {
      sentBatches.push([...messages]);
      return sentBatches.length === 1 ? "這是一隻橘貓" : "牠看起來在睡覺";
    },
  };

  const engine = new ChatEngine({
    persona: "你是大肥魚。",
    completer,
    contextTokens: 4096,
    maxOutputTokens: 512,
    historyMaxMessages: 8,
    queueMaxPending: 4,
  });

  const dataUrl = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
  const r1 = await engine.reply("ch1", "這張圖是什麼", "阿明", {
    images: [{ dataUrl, mimeType: "image/png", filename: "cat.png" }],
  });
  assert.equal(r1, "這是一隻橘貓");

  const firstLast = sentBatches[0]?.[sentBatches[0].length - 1];
  assert.ok(firstLast && firstLast.role === "user" && Array.isArray(firstLast.content));
  assert.equal(firstLast.content[0]?.type, "text");
  assert.equal(firstLast.content[1]?.type, "image_url");

  // 第二輪純文字追問時，歷史中不應包含 data:image base64
  await engine.reply("ch1", "牠在幹嘛", "阿明");
  const serializedSecond = JSON.stringify(sentBatches[1]);
  assert.ok(!serializedSecond.includes("data:image/png;base64"));
  assert.match(serializedSecond, /附圖 1 張/);
});

test("ChatCompletionsClient 在模型未開啟視覺時回報 vision_unsupported 並給友善提示", async () => {
  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        error: { message: "this server was started without the vision encoder, so it cannot read images" },
      }),
      { status: 400 },
    );

  const client = new ChatCompletionsClient(
    {
      apiUrl: "http://127.0.0.1:8081/v1/chat/completions",
      model: "test-model",
      apiKey: undefined,
      timeoutMs: 5000,
      maxOutputTokens: 256,
      temperature: 0.7,
    },
    mockFetch,
  );

  await assert.rejects(
    () =>
      client.complete([
        {
          role: "user",
          content: [
            { type: "text", text: "看圖" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
          ],
        },
      ]),
    (error: unknown) => {
      assert.ok(error instanceof LlmError);
      assert.equal(error.kind, "vision_unsupported");
      assert.match(describeError(error), /沒有開啟看圖功能/);
      return true;
    },
  );
});

test("loadAppConfig 驗證單一模型圖片理解設定", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.vision.enabled, false);
  assert.equal(def.vision.maxImages, 2);
  assert.equal(def.vision.maxImageBytes, 5 * 1024 * 1024);
  assert.equal(def.vision.downloadTimeoutMs, 15000);

  const custom = loadAppConfig({
    ...BASE_ENV,
    VISION_ENABLED: "true",
    VISION_MAX_IMAGES: "3",
    VISION_MAX_IMAGE_MB: "8",
    VISION_DOWNLOAD_TIMEOUT_MS: "20000",
  });
  assert.equal(custom.vision.enabled, true);
  assert.equal(custom.vision.maxImages, 3);
  assert.equal(custom.vision.maxImageBytes, 8 * 1024 * 1024);
  assert.equal(custom.vision.downloadTimeoutMs, 20000);

  assert.throws(() => loadAppConfig({ ...BASE_ENV, VISION_MAX_IMAGES: "9" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VISION_ENABLED: "yes" }), ConfigError);
});
