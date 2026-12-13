import { spawn } from "node:child_process";
import WebSocket from "ws";

let nextSpeechId = 0;

export interface LiveSpeech {
  readonly id: number;
  readonly interimText: string;
  write(chunk: Buffer): void;
  cancel(): void;
  finish(pcm: Buffer): Promise<string>;
}

const endpoint = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export function createLiveSpeech(
  key: string, vocabulary: string[], timeout: number,
  silent: (pcm: Buffer) => boolean, format?: (text: string) => string,
  url = endpoint,
): LiveSpeech {
  const id = ++nextSpeechId;
  let started = 0;
  let connected = 0;
  let sentEnd = 0;
  let socket: WebSocket | undefined;
  let ff: ReturnType<typeof resample> | undefined;
  let pending: Buffer[] = [];
  let ready = false;
  let ended = false;
  let done = false;
  let transcript = "";
  let timer: NodeJS.Timeout | undefined;
  let resolve!: (value: string) => void;
  const result = new Promise<string>(accept => { resolve = accept; });
  let reason = "沒有定稿";
  let interim = "";
  let completed = false;
  let grace: NodeJS.Timeout | undefined;
  function settle(text = "", cause = "沒有定稿") {
    if (done) return;
    done = true;
    reason = cause;
    clearTimeout(grace);
    clearTimeout(timer);
    pending = [];
    ff?.kill();
    socket?.terminate();
    resolve(text.trim());
  }
  function resample() {
    return spawn("ffmpeg", [
      "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
      "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
      "-af", "aresample=16000:resampler=soxr:precision=20", "-ac", "1",
      "-flush_packets", "1", "-f", "s16le", "pipe:1",
    ], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  }
  function send(message: object) {
    if (!done) socket?.send(JSON.stringify(message));
  }
  function audio(chunk: Buffer) {
    send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: chunk.toString("base64") } } });
  }
  function endAudio() {
    sentEnd = Date.now();
    send({ realtimeInput: { activityEnd: {} } });
  }
  function start() {
    started = Date.now();
    const fail = () => settle("", "FFmpeg 管線錯誤");
    ff = resample();
    ff.on("error", fail);
    ff.stdin.on("error", fail);
    ff.stdout.on("error", fail);
    ff.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      if (ready) audio(chunk);
      else pending.push(chunk);
    });
    ff.on("close", code => {
      if (code !== 0) return settle("", "FFmpeg 轉換失敗");
      ended = true;
      if (ready) endAudio();
    });
    connect(false);
  }
  function connect(retried: boolean) {
    socket = new WebSocket(url, { headers: { "x-goog-api-key": key }, handshakeTimeout: timeout });
    socket.on("error", error => {
      const status = /Unexpected server response: (\d{3})/.exec(error.message)?.[1];
      settle("", status ? "HTTP " + status : "WebSocket 連線錯誤");
    });
    socket.on("close", code => {
      if (done) return;
      // 尚未送出音訊才允許重連，沿用暫存的 PCM 和原有逾時，不重送已辨識片段。
      if (!ready && !retried && code === 1011) {
        console.warn("[voice] #" + id + " Gemini 連線設定失敗（1011），原模型重試一次");
        try { connect(true); } catch { settle("", "重新連線失敗"); }
        return;
      }
      settle(ended ? transcript : "", "WebSocket 關閉 " + code);
    });
    socket.on("open", () => send({ setup: {
      model: "models/gemini-transcribe-live-1",
      generationConfig: { responseModalities: ["TEXT"] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      inputAudioTranscription: { languageCodes: [], mode: "VERBATIM", customVocabulary: vocabulary },
    } }));
    socket.on("message", data => {
      try {
        const message = JSON.parse(data.toString());
        if (message.error) {
          const code = message.error.code;
          return settle("", Number.isInteger(code) ? "API 錯誤 " + code : "API 錯誤");
        }
        if (message.setupComplete && !ready) {
          connected = Date.now();
          ready = true;
          send({ realtimeInput: { activityStart: {} } });
          pending.forEach(audio);
          pending = [];
          if (ended) endAudio();
        }
        const content = message.serverContent;
        if (content?.inputTranscription?.text) transcript += content.inputTranscription.text;
        if (typeof content?.interimInputTranscription?.text === "string") interim = content.interimInputTranscription.text;
        if (ended && (content?.generationComplete || content?.turnComplete)) completed = true;
        if (completed && transcript.trim()) settle(transcript);
        else if (completed && !grace) {
          // 完成事件和逐字稿可能分開送達，保留短暫等待時間。
          grace = setTimeout(() => settle("", "完成事件未附定稿"), 350);
        }
      } catch { settle("", "回應解析失敗"); }
    });
  }
  // 先保留短片段，避免單一雜音就建立連線。
  let head: Buffer[] = [];
  let bytes = 0;
  return {
    id,
    get interimText() { return interim; },
    write(chunk) {
      if (done) return;
      if (ff) { ff.stdin.write(chunk); return; }
      head.push(chunk);
      bytes += chunk.length;
      if (bytes < 48000 || silent(chunk)) return;
      try {
        start();
        for (const part of head) ff!.stdin.write(part);
        head = [];
      } catch { settle(); }
    },
    cancel: () => settle(),
    async finish(pcm) {
      if (silent(pcm)) { settle(); console.log("[voice] #" + id + " 低音量，略過"); return ""; }
      if (!ff && !done) {
        try { start(); ff!.stdin.write(pcm); } catch { settle(); }
      }
      if (!done) {
        timer = setTimeout(() => settle(ended ? transcript : "", "等待逾時"), timeout);
        ff?.stdin.end();
      }
      const text = await result;
      if (text) {
        console.log(`[voice] #${id} Gemini 定稿（連線設定 ${connected - started}ms｜送完至定稿 ${Date.now() - sentEnd}ms）`);
        return format ? format(text) : text;
      }
      const stage = !ready ? "連線設定" : !ended ? "音訊轉換" : interim ? "已有暫稿" : "等待文字";
      console.warn("[voice] #" + id + " Gemini 未取得定稿（" + reason + "｜" + stage + "），捨棄此段");
      return "";
    },
  };
}
