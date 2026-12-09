import { access } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import type { AsrConfig } from "../config.js";

export interface AsrProvider {
  readonly name: string;
  transcribe(pcm48kStereo: Buffer): Promise<string>;
}

const DEFAULT_MIN_RMS = 0.008;

/** 將 Discord 收到的 48kHz / 16-bit signed LE / stereo PCM 降採樣為 16kHz mono Float32。 */
export function downsample48kStereoTo16kMonoFloat32(pcm48kStereo: Buffer): Float32Array {
  const frameCount48 = Math.floor(pcm48kStereo.length / 4);
  const frameCount16 = Math.floor(frameCount48 / 3);
  const samples = new Float32Array(frameCount16);
  for (let i = 0; i < frameCount16; i++) {
    let sum = 0;
    for (let k = 0; k < 3; k++) {
      const off = (i * 3 + k) * 4;
      const left = pcm48kStereo.readInt16LE(off);
      const right = pcm48kStereo.readInt16LE(off + 2);
      sum += (left + right) * 0.5;
    }
    samples[i] = sum / (3 * 32768);
  }
  return samples;
}

/** 計算音訊均方根振幅（0～1），用於過濾幾乎沒有人聲的靜音或低音量底噪。 */
export function computePcmRms(pcm48kStereo: Buffer): number {
  const sampleCount = Math.floor(pcm48kStereo.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const normalized = pcm48kStereo.readInt16LE(i * 2) / 32768;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function isSilenceOrNoise(pcm48kStereo: Buffer, minRms: number = DEFAULT_MIN_RMS): boolean {
  return computePcmRms(pcm48kStereo) < minRms;
}

/** 將 16kHz mono Float32 封裝為標準 16-bit PCM WAV（供 OpenAI 相容轉錄 API 上傳）。 */
export function encodePcm16kMonoWav(samples: Float32Array): Buffer {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(16000 * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/** 清理 SenseVoice 等模型可能夾帶的特殊控制標籤（例如 <|zh|><|NEUTRAL|>）；標點由模型輸出，保留不動。 */
export function cleanTranscriptText(raw: string): string {
  return raw
    .replace(/<\|[^|]*\|>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface SherpaOfflineStream {
  acceptWaveform(obj: { sampleRate: number; samples: Float32Array }): void;
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<{ text?: string }>;
}

interface SherpaModule {
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizer>;
  };
}

export interface SherpaSenseVoiceOptions {
  modelDir: string;
  language?: string;
  numThreads?: number;
  formatText?: (text: string) => string;
}

/**
 * 本機 CPU 離線中文／多語辨識（sherpa-onnx-node + 通用版 SenseVoice INT8，不佔 GPU 顯存）。
 * 啟用 useInverseTextNormalization 後輸出含標點與數字正規化；language 可為 zh／en／ja／ko／yue／auto。
 */
export class SherpaSenseVoiceAsrProvider implements AsrProvider {
  readonly name = "sherpa-sensevoice";
  private recognizerPromise: Promise<SherpaOfflineRecognizer> | null = null;
  /** 內部序列佇列：多人同時結束說話時避免多個 CPU ONNX 推論並發搶執行緒。 */
  private decodeTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: SherpaSenseVoiceOptions) {}

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const result = this.decodeTail.then(task, task);
    this.decodeTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async getRecognizer(): Promise<SherpaOfflineRecognizer> {
    if (!this.recognizerPromise) {
      this.recognizerPromise = this.loadRecognizer().catch((error) => {
        this.recognizerPromise = null;
        throw error;
      });
    }
    return this.recognizerPromise;
  }

  private async loadRecognizer(): Promise<SherpaOfflineRecognizer> {
    const modelPath = path.join(this.options.modelDir, "model.int8.onnx");
    const tokensPath = path.join(this.options.modelDir, "tokens.txt");
    try {
      await Promise.all([access(modelPath), access(tokensPath)]);
    } catch {
      throw new Error(
        `找不到本機語音辨識模型檔（${this.options.modelDir}），請先執行 npm run download:asr 下載`,
      );
    }

    const require = createRequire(import.meta.url);
    const sherpa = require("sherpa-onnx-node") as SherpaModule;
    return sherpa.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: modelPath,
          language: this.options.language ?? "zh",
          // sherpa-onnx-node 的欄位名稱是 useInverseTextNormalization（寫成 useItn 會被忽略，不輸出標點與數字正規化）
          useInverseTextNormalization: 1,
        },
        tokens: tokensPath,
        numThreads: this.options.numThreads ?? 4,
        provider: "cpu",
        debug: 0,
      },
    });
  }

  async transcribe(pcm48kStereo: Buffer): Promise<string> {
    if (isSilenceOrNoise(pcm48kStereo)) return "";
    const samples = downsample48kStereoTo16kMonoFloat32(pcm48kStereo);
    if (samples.length < 1600) return "";
    return this.runSerialized(async () => {
      const recognizer = await this.getRecognizer();
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: 16000, samples });
      const result = await recognizer.decodeAsync(stream);
      const cleaned = cleanTranscriptText(result.text ?? "");
      return this.options.formatText && cleaned ? this.options.formatText(cleaned) : cleaned;
    });
  }
}

export interface OpenAiAsrOptions {
  apiUrl: string;
  model: string;
  apiKey?: string;
  language?: string;
  timeoutMs: number;
  formatText?: (text: string) => string;
}

/** OpenAI 相容 /v1/audio/transcriptions 語音辨識端點。 */
export class OpenAiAsrProvider implements AsrProvider {
  readonly name = "openai-asr";

  constructor(
    private readonly options: OpenAiAsrOptions,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async transcribe(pcm48kStereo: Buffer): Promise<string> {
    if (isSilenceOrNoise(pcm48kStereo)) return "";
    const samples = downsample48kStereoTo16kMonoFloat32(pcm48kStereo);
    if (samples.length < 1600) return "";
    const wav = encodePcm16kMonoWav(samples);

    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
    form.append("model", this.options.model);
    if (this.options.language) form.append("language", this.options.language);

    const headers: Record<string, string> = {};
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;

    const response = await this.fetchImpl(this.options.apiUrl, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });

    if (!response.ok) {
      const raw = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 160);
      const detail = this.options.apiKey ? raw.split(this.options.apiKey).join("***") : raw;
      throw new Error(`ASR API 回應 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }

    const payload = (await response.json()) as { text?: unknown };
    const cleaned = cleanTranscriptText(typeof payload.text === "string" ? payload.text : "");
    return this.options.formatText && cleaned ? this.options.formatText(cleaned) : cleaned;
  }
}

export function createAsrProvider(
  config: AsrConfig,
  formatText?: (text: string) => string,
): AsrProvider | null {
  if (config.provider === "none") return null;
  if (config.provider === "sherpa") {
    return new SherpaSenseVoiceAsrProvider({
      modelDir: config.modelDir,
      language: config.language,
      numThreads: config.threads,
      ...(formatText ? { formatText } : {}),
    });
  }
  return new OpenAiAsrProvider({
    apiUrl: config.apiUrl!,
    model: config.model!,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    language: config.language,
    timeoutMs: config.timeoutMs,
    ...(formatText ? { formatText } : {}),
  });
}
