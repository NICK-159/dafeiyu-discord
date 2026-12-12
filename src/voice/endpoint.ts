import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { downsample48kStereoTo16kMonoFloat32 } from "./asr.js";

interface Detector {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  pop(): void;
  reset(): void;
}

export function detectorPool(model: string) {
  if (!existsSync(model)) throw new Error("缺少 Silero VAD 模型");
  const { Vad } = createRequire(import.meta.url)("sherpa-onnx-node") as {
    Vad: new (options: object, seconds: number) => Detector;
  };
  const create = () => new Vad({
    sileroVad: { model, threshold: 0.45, windowSize: 512, minSpeechDuration: 0.064,
      minSilenceDuration: 0.064, maxSpeechDuration: 30 },
    sampleRate: 16000, numThreads: 1,
  }, 40);
  const free = [create()];
  return () => {
    const vad = free.pop() ?? create();
    return {
      speech(chunk: Buffer) {
        vad.acceptWaveform(downsample48kStereoTo16kMonoFloat32(chunk));
        while (!vad.isEmpty()) vad.pop();
        return vad.isDetected();
      },
      release() {
        vad.reset();
        if (free.length < 8) free.push(vad);
      },
    };
  };
}

// 暫稿只供切句使用，絕不交給對話模型。
export function pauseMs(text: string, limit: number): number {
  const raw = text.trim();
  const words = raw.replace(/[。.!！?？,，、…]+$/u, "").trim();
  if (!words) return Math.min(limit, 600);
  if (/^(?:大肥[魚鱼]|肥[魚鱼])$|(?:幫我|帮我|那個|那个|我覺得|我觉得|然後|然后|可是|所以|ちょっと待って|けど|それで|\b(?:and|but|because|um|the|can you))$/iu.test(words)
      || /[,，、…]$|\.\.\.$/u.test(raw)) return limit;
  if (/[。.!！?？]$/u.test(raw) || /(?:嗎|吗|呢|幹嘛啊|干嘛啊|ですか|ますか|だよ)$/u.test(words)) return Math.min(limit, 200);
  return Math.min(limit, 500);
}

export class SpeechEndpoint {
  private last = 0;
  private stale = "";
  private timer?: NodeJS.Timeout;
  constructor(private limit: number, private interim: () => string, private end: () => void) {}

  heard() {
    if (this.timer && Date.now() - this.last >= 160) this.stale = this.interim();
    this.last = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(this.check, 200);
  }

  private check = () => {
    const text = this.interim();
    const remaining = pauseMs(text === this.stale ? "" : text, this.limit) - (Date.now() - this.last);
    if (remaining <= 0) this.end();
    else this.timer = setTimeout(this.check, Math.min(remaining, 50));
  };

  stop() { clearTimeout(this.timer); }
}
