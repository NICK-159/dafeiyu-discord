import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { TtsConfig } from "../config.js";
import { stripSpeechEmotionTags } from "../core/text.js";
import { FishRvcTtsProvider } from "./fish-rvc-tts.js";
import { GptSovitsTtsProvider } from "./gpt-sovits-tts.js";

export interface TtsSynthesizeOptions {
  voice?: string;
  signal?: AbortSignal;
  /**
   * 選填：這段文字要用的情緒名稱（須為該 Provider 的 speechEmotions 之一）。
   * 不支援或不認得時，Provider 一律以預設語氣合成，不可因此失敗。
   */
  emotion?: string;
}

export interface TtsProvider {
  readonly name: string;
  readonly defaultVoice: string;
  /**
   * 選填：此 Provider 會自行依 [ja]／[en] 語系標記分段合成。
   * 為 true 時語音聊天會請主模型輸出語系標記，並改用保留標記的短句切分。
   */
  readonly speechLangTags?: boolean;
  /**
   * 選填：此 Provider 可切換的情緒名稱清單（不含預設語氣）。
   * 非空時語音聊天會請主模型用 [tone:名稱] 標出每句的情緒，並把每句的情緒經 TtsSynthesizeOptions.emotion 傳入。
   * 未宣告或為空陣列時不附任何語氣指引；模型誤輸出的語氣標記仍會被剝除，不會念出來。
   */
  readonly speechEmotions?: readonly string[];
  /** 選填：單一固定聲線的試聽名稱；有設定時 /voice 試聽（未指定聲線）只播這一個聲線。 */
  readonly previewLabel?: string;
  synthesizeToPcm48k(text: string, options?: TtsSynthesizeOptions): Promise<Buffer>;
  /** 選填：預先啟動並載入常駐語音模型（不阻斷主啟動流程）。 */
  warmUp?(): Promise<void>;
  /** 選填：關閉常駐語音合成子程序並釋放顯存。 */
  close?(): Promise<void>;
}

export interface PreviewVoiceInfo {
  id: string;
  label: string;
  sample: string;
}

/** 內建可直接在語音頻道試聽的中文 Edge-TTS 聲線（皆經實測可用）。 */
export const TAIWAN_PREVIEW_VOICES: readonly PreviewVoiceInfo[] = [
  {
    id: "zh-TW-HsiaoYuNeural",
    label: "曉雨（輕快台灣女聲）",
    sample: "哈囉，我是曉雨聲線的大肥魚，講話比較輕快，聽聽看合不合你胃口？",
  },
  {
    id: "zh-TW-HsiaoChenNeural",
    label: "曉臻（柔和台灣女聲）",
    sample: "嗨，我是曉臻聲線的大肥魚，語氣比較柔和清楚，平常聊天很耐聽。",
  },
  {
    id: "zh-CN-YunxiNeural",
    label: "雲希（清爽中文男聲）",
    sample: "安安，我是雲希聲線的大肥魚，走清爽男聲路線，吐槽起來比較自然。",
  },
  {
    id: "zh-CN-YunjianNeural",
    label: "雲健（沉穩磁性男聲）",
    sample: "哈囉，我是雲健聲線的大肥魚，聲音比較低沉有磁性，講幹話特別一本正經。",
  },
];

/** 清理 Markdown 與網址等不適合朗讀的符號，並切分為短句以利按句合成與中途打斷。 */
export function splitSpeechSentences(raw: string, maxCharsPerSentence: number = 90): string[] {
  // 語氣標記只有支援情緒的 Provider 會用到；其他 Provider 不可把它念出來
  const cleaned = stripSpeechEmotionTags(raw)
    .replace(/```[\s\S]*?```/g, "程式碼省略。")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[`*_~#>[\]()]/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();

  if (!cleaned) return [];

  const chunks = cleaned
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0 && /[\p{L}\p{N}]/u.test(s));

  const sentences: string[] = [];
  for (const chunk of chunks) {
    if (chunk.length <= maxCharsPerSentence) {
      sentences.push(chunk);
      continue;
    }
    // 過長單句依逗號或固定長度切開
    const subParts = chunk.split(/(?<=[，,、])/);
    let current = "";
    for (const part of subParts) {
      if (current && current.length + part.length > maxCharsPerSentence) {
        sentences.push(current.trim());
        current = part;
      } else {
        current += part;
      }
    }
    if (current.trim()) sentences.push(current.trim());
  }
  return sentences;
}

/** 使用本機 FFmpeg 將 MP3／WAV／OGG 轉碼為 Discord 使用的 48kHz stereo 16-bit LE PCM。 */
export function decodeAudioToPcm48k(audioBuffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("已中止音訊轉碼", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "pipe:1",
    ]);

    const chunks: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = (): void => {
      ff.kill("SIGKILL");
      finish(() => reject(new DOMException("已中止音訊轉碼", "AbortError")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    ff.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ff.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    ff.stdin.on("error", () => {
      // 若中止或 ffmpeg 提前結束，忽略 EPIPE
    });
    ff.once("error", (error) => {
      finish(() => reject(new Error(`無法啟動 FFmpeg 轉碼：${error.message}`)));
    });
    ff.once("close", (code) => {
      if (code === 0) {
        finish(() => resolve(Buffer.concat(chunks)));
      } else {
        finish(() =>
          reject(new Error(`FFmpeg 轉碼失敗（代碼 ${code}）${stderr ? `：${stderr.trim().slice(0, 160)}` : ""}`)),
        );
      }
    });

    ff.stdin.end(audioBuffer);
  });
}

interface MsEdgeTtsInstance {
  setMetadata(voice: string, outputFormat: string): Promise<void>;
  toStream(
    text: string,
    options?: { rate?: string; pitch?: string },
  ): { audioStream: AsyncIterable<Buffer> };
  close(): void;
}

interface MsEdgeTtsModule {
  MsEdgeTTS: new () => MsEdgeTtsInstance;
  OUTPUT_FORMAT: { AUDIO_24KHZ_48KBITRATE_MONO_MP3: string };
}

export interface EdgeTtsOptions {
  voice: string;
  rate?: string;
  pitch?: string;
  timeoutMs: number;
}

/** 微軟 Edge 神經語音（免費、免顯存、內建多組台灣中文聲線）。 */
export class EdgeTtsProvider implements TtsProvider {
  readonly name = "edge-tts";
  readonly defaultVoice: string;

  constructor(private readonly options: EdgeTtsOptions) {
    this.defaultVoice = options.voice;
  }

  async synthesizeToPcm48k(text: string, opts: TtsSynthesizeOptions = {}): Promise<Buffer> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.signal?.aborted) {
        throw new DOMException("已中止語音合成", "AbortError");
      }
      try {
        return await this.synthesizeOnce(text, opts);
      } catch (error) {
        lastError = error;
        const aborted =
          opts.signal?.aborted ||
          (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
        if (aborted || attempt === 1) throw error;
      }
    }
    throw lastError;
  }

  private async synthesizeOnce(text: string, opts: TtsSynthesizeOptions): Promise<Buffer> {
    if (opts.signal?.aborted) {
      throw new DOMException("已中止語音合成", "AbortError");
    }
    const require = createRequire(import.meta.url);
    const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts") as MsEdgeTtsModule;
    const tts = new MsEdgeTTS();
    const voice = opts.voice?.trim() || this.options.voice;

    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs);
    const combinedSignal = opts.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;

    const onAbort = (): void => {
      try {
        tts.close();
      } catch {
        // 忽略
      }
    };
    combinedSignal.addEventListener("abort", onAbort, { once: true });

    try {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      if (combinedSignal.aborted) {
        throw new DOMException("已中止語音合成", "AbortError");
      }
      const streamOpts: { rate?: string; pitch?: string } = {};
      if (this.options.rate && this.options.rate !== "+0%") streamOpts.rate = this.options.rate;
      if (this.options.pitch && this.options.pitch !== "+0Hz") streamOpts.pitch = this.options.pitch;

      const { audioStream } = tts.toStream(
        text,
        Object.keys(streamOpts).length > 0 ? streamOpts : undefined,
      );
      const mp3Chunks: Buffer[] = [];
      for await (const chunk of audioStream) {
        if (combinedSignal.aborted) {
          throw new DOMException("已中止語音合成", "AbortError");
        }
        mp3Chunks.push(chunk);
      }
      const mp3 = Buffer.concat(mp3Chunks);
      if (mp3.length === 0) {
        throw new Error("Edge-TTS 未回傳音訊資料");
      }
      return await decodeAudioToPcm48k(mp3, combinedSignal);
    } catch (error) {
      if (opts.signal?.aborted) {
        throw new DOMException("已中止語音合成", "AbortError");
      }
      if (timeoutSignal.aborted) {
        throw new DOMException("語音合成逾時", "TimeoutError");
      }
      throw error;
    } finally {
      combinedSignal.removeEventListener("abort", onAbort);
      try {
        tts.close();
      } catch {
        // 忽略
      }
    }
  }
}

export interface OpenAiTtsOptions {
  apiUrl: string;
  model: string;
  voice: string;
  apiKey?: string;
  timeoutMs: number;
}

/** OpenAI 相容 /v1/audio/speech 端點（可無痛接 OpenAI TTS、GPT-SoVITS、Fish Speech 等）。 */
export class OpenAiTtsProvider implements TtsProvider {
  readonly name = "openai-tts";
  readonly defaultVoice: string;

  constructor(
    private readonly options: OpenAiTtsOptions,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly decodeFn: (buf: Buffer, signal?: AbortSignal) => Promise<Buffer> = decodeAudioToPcm48k,
  ) {
    this.defaultVoice = options.voice;
  }

  async synthesizeToPcm48k(text: string, opts: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const timeoutSignal = AbortSignal.timeout(this.options.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    const response = await this.fetchImpl(this.options.apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.options.model,
        input: text,
        voice: opts.voice?.trim() || this.options.voice,
        response_format: "mp3",
      }),
      signal,
    });

    if (!response.ok) {
      const raw = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 160);
      const detail = this.options.apiKey ? raw.split(this.options.apiKey).join("***") : raw;
      throw new Error(`TTS API 回應 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const audioBuffer = Buffer.from(await response.arrayBuffer());
    if (audioBuffer.length === 0) {
      throw new Error("TTS API 未回傳音訊資料");
    }
    return this.decodeFn(audioBuffer, signal);
  }
}

export function createTtsProvider(config: TtsConfig): TtsProvider | null {
  if (config.provider === "none") return null;
  if (config.provider === "edge") {
    return new EdgeTtsProvider({
      voice: config.voice,
      rate: config.rate,
      pitch: config.pitch,
      timeoutMs: config.timeoutMs,
    });
  }
  if (config.provider === "fish-rvc") {
    if (!config.fishRvc) {
      throw new Error("TTS_PROVIDER=fish-rvc 缺少必要路徑設定");
    }
    return new FishRvcTtsProvider({
      config: config.fishRvc,
      timeoutMs: config.timeoutMs,
    });
  }
  if (config.provider === "gpt-sovits") {
    if (!config.gptSovits) {
      throw new Error("TTS_PROVIDER=gpt-sovits 缺少必要路徑設定");
    }
    return new GptSovitsTtsProvider({
      config: config.gptSovits,
      timeoutMs: config.timeoutMs,
    });
  }
  return new OpenAiTtsProvider({
    apiUrl: config.apiUrl!,
    model: config.model!,
    voice: config.voice,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    timeoutMs: config.timeoutMs,
  });
}
