import { spawn } from "node:child_process";
import WebSocket from "ws";
import type { AsrProvider } from "./asr.js";

export interface LiveSpeech {
  write(chunk: Buffer): void;
  cancel(): void;
  finish(pcm: Buffer): Promise<string>;
}

const endpoint = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export function createLiveSpeech(
  key: string, vocabulary: string[], timeout: number, fallback: AsrProvider,
  silent: (pcm: Buffer) => boolean, format?: (text: string) => string,
  url = endpoint,
): LiveSpeech {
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
  function settle(text = "") {
    if (done) return;
    done = true;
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
    send({ realtimeInput: { activityEnd: {} } });
  }
  function start() {
    const fail = () => settle();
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
      if (code !== 0) return fail();
      ended = true;
      if (ready) endAudio();
    });
    socket = new WebSocket(url, { headers: { "x-goog-api-key": key }, handshakeTimeout: timeout });
    socket.on("error", fail);
    socket.on("close", fail);
    socket.on("open", () => send({ setup: {
      model: "models/gemini-transcribe-live-1",
      generationConfig: { responseModalities: ["TEXT"] },
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      inputAudioTranscription: { languageCodes: [], mode: "VERBATIM", customVocabulary: vocabulary },
    } }));
    socket.on("message", data => {
      try {
        const message = JSON.parse(data.toString());
        if (message.error) return fail();
        if (message.setupComplete && !ready) {
          ready = true;
          send({ realtimeInput: { activityStart: {} } });
          pending.forEach(audio);
          pending = [];
          if (ended) endAudio();
        }
        const content = message.serverContent;
        if (content?.inputTranscription?.text) transcript += content.inputTranscription.text;
        if (ended && content?.generationComplete) settle(transcript);
      } catch { fail(); }
    });
  }
  // 先保留短片段，避免單一雜音就建立連線。
  let head: Buffer[] = [];
  let bytes = 0;
  return {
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
      if (silent(pcm)) { settle(); return ""; }
      if (!ff && !done) {
        try { start(); ff!.stdin.write(pcm); } catch { settle(); }
      }
      if (!done) {
        timer = setTimeout(() => settle(), timeout);
        ff?.stdin.end();
      }
      const text = await result;
      if (text) return format ? format(text) : text;
      console.warn("[voice] Gemini 未取得定稿，改用本機 Qwen3-ASR");
      return fallback.transcribe(pcm);
    },
  };
}
