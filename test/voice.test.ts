import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { AudioPlayerStatus, StreamType, createAudioResource, type AudioResource } from "@discordjs/voice";
import OpusScript from "opusscript";
import { MessageFlags, type VoiceBasedChannel } from "discord.js";
import {
  OpenAiAsrProvider,
  SherpaQwen3AsrProvider,
  SherpaSenseVoiceAsrProvider,
  cleanTranscriptText,
  createAsrProvider,
  downsample48kStereoTo16kMonoFloat32,
  encodePcm16kMonoWav,
  isSilenceOrNoise,
} from "../src/voice/asr.js";
import {
  ASR_MODEL_BASE_URL,
  ASR_MODEL_FILES,
  ASR_MODEL_REPO,
  ASR_MODEL_SPECS,
  QWEN3_ASR_MODEL_FILES,
  QWEN3_ASR_MODEL_REPO,
  planAsrModelDownload,
  selectAsrModelSpec,
  toQwen3AsrHotwords,
  toQwen3AsrLanguage,
} from "../src/voice/asr-model.js";
import { ChatEngine, TURN_CONTEXT_HEADER, type Replier, type ReplyContext } from "../src/core/chat.js";
import type { ChatMessage } from "../src/core/llm.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord/discord.js";
import { OpenAiTtsProvider, splitSpeechSentences } from "../src/voice/tts.js";
import {
  VOICE_ASR_NOTE,
  VoiceChatPipeline,
  formatVoiceBatchPrompt,
  isExplicitInterrupt,
  matchWakeWord,
  unwrapSpeakerBrackets,
  voiceSpeakerName,
} from "../src/voice/voice-chat.js";
import {
  DiscordVoiceManager,
  FadeablePcmStream,
  PCM_BYTES_PER_SECOND,
  PCM_FRAME_BYTES,
  PcmSegmentCollector,
  generateTestTonePcm,
  type SongPlayback,
  type VoiceController,
  type VoiceGuildStatus,
  type VoiceSegment,
} from "../src/voice/voice.js";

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

test("generateTestTonePcm 產出正確長度的 48kHz stereo 16-bit PCM 且無靜音或溢位", () => {
  const buf = generateTestTonePcm(400, 0.2);
  const expectedBytes = Math.floor((48000 * 400) / 1000) * 4;
  assert.equal(buf.length, expectedBytes);
  let maxAbs = 0;
  for (let i = 0; i < buf.length; i += 2) {
    const sample = Math.abs(buf.readInt16LE(i));
    if (sample > maxAbs) maxAbs = sample;
  }
  assert.ok(maxAbs > 1000 && maxAbs <= 32767);
});

test("PcmSegmentCollector 過濾過短雜音、精確計時並限制單段最大秒數", () => {
  const shortCollector = new PcmSegmentCollector(10, 250);
  shortCollector.push(Buffer.alloc(Math.floor(PCM_BYTES_PER_SECOND * 0.1)));
  assert.equal(shortCollector.finalize(), null);

  const bounded = new PcmSegmentCollector(2, 250);
  const oneSec = Buffer.alloc(PCM_BYTES_PER_SECOND, 1);
  assert.equal(bounded.push(oneSec), true);
  assert.equal(bounded.push(oneSec), false);
  // 超過 2 秒上限後不再寫入
  assert.equal(bounded.push(oneSec), false);
  const merged = bounded.finalize();
  assert.ok(merged);
  assert.equal(merged.length, PCM_BYTES_PER_SECOND * 2);
  assert.equal(bounded.durationMs, 2000);
});

test("FadeablePcmStream 插話中斷時平滑淡出至零並補靜音收尾幀，避免爆音截斷", async () => {
  // 產生 1 秒固定振幅（約 16000）方波/恆定值 PCM，方便精確驗證淡入淡出包絡
  const oneSec = Buffer.alloc(PCM_BYTES_PER_SECOND);
  for (let i = 0; i < oneSec.length; i += 2) {
    oneSec.writeInt16LE(16000, i);
  }

  const stream = new FadeablePcmStream(oneSec, {
    fadeInMs: 5,
    interruptFadeOutMs: 60,
    trailingSilenceFrames: 3,
  });

  const chunks: Buffer[] = [];
  let frameIndex = 0;
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
    frameIndex += 1;
    if (frameIndex === 5) {
      // 播了 100ms 後模擬插話中斷
      stream.fadeOutAndEnd();
    }
  }

  const combined = Buffer.concat(chunks);
  // 應提早結束（5 幀原音 + 最多 1 幀高水位緩衝 + 3 幀淡出 + 3 幀靜音 = 遠小於 1 秒 50 幀）
  assert.ok(combined.length < oneSec.length / 2, "中斷後不應繼續播完整段 1 秒音訊");

  // 驗證開頭第 1 個樣本已淡入從 0 起步
  assert.equal(combined.readInt16LE(0), 0);

  // 驗證結尾 3 幀（60ms）全為純靜音 0，供 Discord Opus 編解碼器平滑收口
  const silenceBytes = PCM_FRAME_BYTES * 3;
  const tailSilence = combined.subarray(combined.length - silenceBytes);
  let tailMaxAbs = 0;
  for (let i = 0; i < tailSilence.length; i += 2) {
    const v = Math.abs(tailSilence.readInt16LE(i));
    if (v > tailMaxAbs) tailMaxAbs = v;
  }
  assert.equal(tailMaxAbs, 0, "結尾 3 幀應全為純靜音 0");

  // 驗證靜音前最後 60ms 的淡出區振幅由高平滑遞減至接近 0
  const fadeZone = combined.subarray(combined.length - silenceBytes - PCM_FRAME_BYTES * 3, combined.length - silenceBytes);
  const fadeStartSample = Math.abs(fadeZone.readInt16LE(0));
  const fadeMidSample = Math.abs(fadeZone.readInt16LE(Math.floor(fadeZone.length / 2) & ~3));
  const fadeEndSample = Math.abs(fadeZone.readInt16LE(fadeZone.length - 4));
  assert.ok(fadeStartSample > 12000, `淡出起點應維持原音量附近，實得 ${fadeStartSample}`);
  assert.ok(fadeMidSample < fadeStartSample && fadeMidSample > fadeEndSample, "淡出中段應平滑遞減");
  assert.ok(fadeEndSample < 500, `淡出尾端應趨近 0，實得 ${fadeEndSample}`);
});

test("FadeablePcmStream 的 leadingSilenceFrames 先送全零幀，其後與未加時逐位元組相同", async () => {
  const pcm = Buffer.alloc(PCM_FRAME_BYTES * 6);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(1000 + (i % 20000), i);
  const collect = async (stream: FadeablePcmStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return chunks;
  };

  const plain = await collect(new FadeablePcmStream(pcm));
  // 預設不加靜音：第一幀就是淡入後的原資料，總長只多 3 幀收尾靜音。
  assert.equal(plain.length, 9);
  assert.equal(plain[0]!.readInt16LE(0), 0);
  assert.ok(plain[0]!.readInt16LE(PCM_FRAME_BYTES - 4) > 1000);
  assert.deepEqual(plain[2], pcm.subarray(PCM_FRAME_BYTES * 2, PCM_FRAME_BYTES * 3));

  const led = await collect(new FadeablePcmStream(pcm, { leadingSilenceFrames: 1 }));
  assert.equal(led.length, plain.length + 1);
  assert.deepEqual(led[0], Buffer.alloc(PCM_FRAME_BYTES));
  // 靜音不佔用 pcm 的位置：淡入、淡出、收尾都和未加時一樣。
  assert.deepEqual(Buffer.concat(led.slice(1)), Buffer.concat(plain));

  // 還沒送出任何幀就被中止：仍先送靜音幀，再走 60ms 淡出與收尾靜音。
  const direct = new FadeablePcmStream(pcm);
  direct.fadeOutAndEnd();
  const stopped = new FadeablePcmStream(pcm, { leadingSilenceFrames: 2 });
  stopped.fadeOutAndEnd();
  const [directOut, stoppedOut] = [await collect(direct), await collect(stopped)];
  assert.deepEqual(Buffer.concat(stoppedOut.slice(0, 2)), Buffer.alloc(PCM_FRAME_BYTES * 2));
  assert.deepEqual(Buffer.concat(stoppedOut.slice(2)), Buffer.concat(directOut));
});

test("playPcmAndWait 可操作的播放在每次起播與跳轉後先送一幀靜音，position 不因此超前", async () => {
  const frames = 600; // 12 秒
  const pcm = Buffer.alloc(PCM_FRAME_BYTES * frames);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(8000, i);
  const starts: Buffer[] = [];
  const manager = new DiscordVoiceManager({ hooks: { onPlaybackAudioStart: (_guild, audio) => { starts.push(audio); } } });
  const player = Object.assign(new EventEmitter(), {
    state: { status: AudioPlayerStatus.Playing },
    resource: undefined as AudioResource | undefined,
    // 真正的播放器換資源時會銷毀舊的串流與編碼器。
    play(resource: AudioResource) { this.resource?.playStream.destroy(); this.resource = resource; },
    pause() { this.state = { status: AudioPlayerStatus.Paused }; return true; },
    unpause() { this.state = { status: AudioPlayerStatus.Playing }; return true; },
    stop() { return true; },
  });
  const session: { player: typeof player; activeStream: FadeablePcmStream | null } = { player, activeStream: null };
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("g", session);
  // 像播放器一樣每次取一個 Opus 封包；真正的 AudioResource 每取一個就把 playbackDuration 加 20ms。
  const pull = async (count: number) => {
    for (let got = 0, spins = 0; got < count; spins++) {
      assert.ok(spins < 5000, "編碼器沒有產出封包");
      if (player.resource!.read()) got++;
      else await tick();
    }
  };
  const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " 應為 " + expected);

  let playback: SongPlayback | undefined;
  const playing = manager.playPcmAndWait("g", pcm, undefined, controls => { playback = controls; });
  assert.ok(playback);
  const firstStream = session.activeStream;
  assert.equal(playback.position, 0);
  await pull(1);
  assert.equal(player.resource!.playbackDuration, 20);
  near(playback.position, 0); // 這一幀是靜音，歌曲還沒前進
  await pull(2);
  near(playback.position, 0.04);

  playback.seek(10);
  assert.notEqual(session.activeStream, firstStream);
  assert.equal(playback.position, 10);
  await pull(1);
  near(playback.position, 10);
  await pull(3);
  near(playback.position, 10.06);
  // 快轉、倒轉以 position 為基準，不能每按一次多漂 20ms。
  playback.seek(playback.position - 10);
  near(playback.position, 0.06);

  // 暫停中跳轉：位置立刻是目標值，繼續播放後從那裡起算。
  assert.equal(playback.pause(), true);
  playback.seek(3);
  assert.equal(playback.position, 3);
  assert.equal(playback.resume(), true);
  near(playback.position, 3);
  await pull(2);
  near(playback.position, 3.02);
  // 交給嘴型與舞台的音訊仍從跳轉點的樣本開始，沒有被靜音幀推移。
  assert.deepEqual(starts.map(audio => (pcm.length - audio.length) / PCM_BYTES_PER_SECOND), [0, 10, 0.06, 3]);

  player.resource!.playStream.destroy();
  player.emit(AudioPlayerStatus.Idle);
  assert.equal(await playing, true);

  // 沒有操作介面的播放（語音句子）不加靜音：5 幀內容加 3 幀收尾，共 8 個封包。
  const speech = manager.playPcmAndWait("g", pcm.subarray(0, PCM_FRAME_BYTES * 5));
  let packets = 0;
  for (let spins = 0; !player.resource!.ended; spins++) {
    assert.ok(spins < 5000, "語音串流沒有結束");
    if (player.resource!.read()) packets++;
    else await tick();
  }
  assert.equal(packets, 8);
  player.emit(AudioPlayerStatus.Idle);
  assert.equal(await speech, true);
});

test("跳轉後接收端沿用解碼器：開頭的靜音幀讓新內容不被上一段的編碼狀態放大", async () => {
  // 1.2 秒接近滿刻度的低音，後面接小聲的段落。跳轉會換新的 Opus 編碼器，Discord 用戶端的解碼器卻沿用。
  const tone = (frames: number, hz: number, level: number) => {
    const out = Buffer.alloc(PCM_FRAME_BYTES * frames);
    for (let n = 0; n < frames * 960; n++) {
      const value = Math.round(level * Math.sin(2 * Math.PI * hz * n / 48000));
      out.writeInt16LE(value, n * 4);
      out.writeInt16LE(value, n * 4 + 2);
    }
    return out;
  };
  const quiet = tone(30, 440, 1500);
  const pcm = Buffer.concat([tone(60, 220, 26000), quiet]);
  const manager = new DiscordVoiceManager({ hooks: {} });
  const player = Object.assign(new EventEmitter(), {
    state: { status: AudioPlayerStatus.Playing },
    resource: undefined as AudioResource | undefined,
    play(resource: AudioResource) { this.resource?.playStream.destroy(); this.resource = resource; },
    pause: () => false, unpause: () => false, stop: () => true,
  });
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("g", { player, activeStream: null });
  const pull = async (resource: AudioResource, count: number) => {
    const packets: Buffer[] = [];
    for (let spins = 0; packets.length < count; spins++) {
      assert.ok(spins < 5000, "編碼器沒有產出封包");
      const packet = resource.read();
      if (packet) packets.push(Buffer.from(packet));
      else await tick();
    }
    return packets;
  };
  // 沿用的解碼器先解完大聲段再解跳轉後的封包，參考值是全新的解碼器解同一批封包。
  // 解碼有 6.5ms 延遲，新內容的前 10ms 還含上一段的尾巴，所以量第 10 到 30ms 的峰值。
  const heard = (before: Buffer[], after: Buffer[], leadFrames: number) => {
    const reused = new OpusScript(48000, 2), fresh = new OpusScript(48000, 2);
    try {
      for (const packet of before) reused.decode(packet);
      const peak = (decoder: OpusScript) => {
        const audio = Buffer.concat(after.map(packet => Buffer.from(decoder.decode(packet))));
        let max = 0;
        for (let i = (leadFrames * 960 + 480) * 4; i < (leadFrames * 960 + 1440) * 4; i += 2) {
          max = Math.max(max, Math.abs(audio.readInt16LE(i)));
        }
        return max;
      };
      return { got: peak(reused), ref: peak(fresh) };
    } finally {
      reused.delete();
      fresh.delete();
    }
  };

  let playback: SongPlayback | undefined;
  const playing = manager.playPcmAndWait("g", pcm, undefined, controls => { playback = controls; });
  assert.ok(playback);
  const before = await pull(player.resource!, 50);
  playback.seek(1.2);
  const after = await pull(player.resource!, 10);
  // 全零的一幀只佔幾個位元組，編解碼兩端的能量狀態在這一幀歸到同一個值。
  assert.ok(after[0]!.length <= 3, "跳轉後第一個封包應是靜音幀，實得 " + after[0]!.length + " 位元組");
  const fixed = heard(before, after, 1);
  assert.ok(Math.abs(fixed.ref - 1500) < 100, "參考值應是小聲段本身，實得 " + fixed.ref);
  assert.ok(fixed.got <= fixed.ref * 1.05, "跳轉後的峰值 " + fixed.got + " 超過參考 " + fixed.ref);

  // 對照：同一段內容不加靜音幀，沿用的解碼器會把它放大數倍。這個對照失效表示上面的檢查已量不到問題。
  const bare = createAudioResource(new FadeablePcmStream(quiet), { inputType: StreamType.Raw, inlineVolume: true });
  const direct = await pull(bare, 10);
  bare.playStream.destroy();
  const broken = heard(before, direct, 0);
  assert.ok(Math.abs(broken.ref - 1500) < 100);
  assert.ok(broken.got > broken.ref * 1.5, "不加靜音幀時應重現爆音，實得 " + broken.got + " 對 " + broken.ref);

  player.resource!.playStream.destroy();
  player.emit(AudioPlayerStatus.Idle);
  assert.equal(await playing, true);
});

test("handleSlashCommand 處理 /join、/leave、/stop、/voice-test（白名單與 Ephemeral 強制隔離）", async () => {
  const allowed = { mode: "whitelist" as const, channels: new Set(["111111111111111111"]) };
  const replies: Array<{ content: string; ephemeral: boolean }> = [];
  let joinedStatus: VoiceGuildStatus | null = null;
  let stoppedCount = 0;
  let toneCount = 0;

  const fakeVoice: VoiceController = {
    async join(channel) {
      joinedStatus = {
        guildId: "g1",
        channelId: channel.id,
        channelName: channel.name,
        connected: true,
        listening: true,
        playing: false,
        daveEnabled: true,
      };
      return { channelName: channel.name, testTonePlayed: true };
    },
    leave(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      joinedStatus = null;
      return true;
    },
    stopPlayback(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      stoppedCount += 1;
      return true;
    },
    playTestTone(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      toneCount += 1;
      return true;
    },
    async playPcmAndWait(guildId) {
      return Boolean(joinedStatus && joinedStatus.guildId === guildId);
    },
    getStatus(guildId) {
      return joinedStatus?.guildId === guildId ? joinedStatus : null;
    },
    handleBotVoiceStateUpdate() {
      // noop
    },
    destroyAll() {
      joinedStatus = null;
    },
  };

  const makeInteraction = (
    commandName: string,
    opts: { channelId?: string; voiceChannel?: VoiceBasedChannel | null } = {},
  ): SlashCommandInteraction => ({
    commandName,
    guildId: "g1",
    channelId: opts.channelId ?? "111111111111111111",
    userId: "u1",
    getStringOption: () => null,
    getMemberVoiceChannel: async () => opts.voiceChannel ?? null,
    reply: async (payload) => {
      replies.push({ content: payload.content, ephemeral: payload.flags === MessageFlags.Ephemeral });
    },
  });

  // 非白名單頻道被拒
  await handleSlashCommand(
    makeInteraction("join", { channelId: "999999999999999999" }),
    allowed,
    dummyReplier,
    { voice: fakeVoice },
  );
  assert.match(replies[0]?.content ?? "", /沒有開放/);
  assert.equal(replies[0]?.ephemeral, true);

  // 未啟用語音時提示
  await handleSlashCommand(makeInteraction("join"), allowed, dummyReplier, { voice: null });
  assert.match(replies[1]?.content ?? "", /語音功能目前已停用/);

  // 使用者未在語音頻道
  await handleSlashCommand(makeInteraction("join", { voiceChannel: null }), allowed, dummyReplier, {
    voice: fakeVoice,
  });
  assert.match(replies[2]?.content ?? "", /不在任何語音頻道/);

  // 正常加入語音頻道
  const fakeChannel = { id: "vc1", name: "語音測試房" } as unknown as VoiceBasedChannel;
  await handleSlashCommand(
    makeInteraction("join", { voiceChannel: fakeChannel }),
    allowed,
    dummyReplier,
    { voice: fakeVoice },
  );
  assert.match(replies[3]?.content ?? "", /語音測試房/);
  assert.match(replies[3]?.content ?? "", /DAVE/);
  assert.match(replies[3]?.content ?? "", /不保存原始錄音/);

  // /voice-test 與 /stop
  await handleSlashCommand(makeInteraction("voice-test"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(toneCount, 1);
  assert.match(replies[4]?.content ?? "", /已送出測試提示音/);

  await handleSlashCommand(makeInteraction("stop"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(stoppedCount, 1);
  assert.match(replies[5]?.content ?? "", /已停止目前的語音播放/);

  // /leave 離開並釋放
  await handleSlashCommand(makeInteraction("leave"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(joinedStatus, null);
  assert.match(replies[6]?.content ?? "", /已離開語音頻道/);
  assert.ok(replies.every((r) => r.ephemeral));
});

test("loadAppConfig 驗證語音傳輸、ASR 與 TTS 設定", () => {
  const env = { ...BASE_ENV, ASR_PROVIDER: "gemini-live" };
  assert.throws(() => loadAppConfig(env), /GEMINI_API_KEY/);
  const live = loadAppConfig({ ...env, GEMINI_API_KEY: "test", GEMINI_ASR_CUSTOM_VOCABULARY: "大肥魚， Jett, Jett,初音ミク" });
  assert.deepEqual(live.voice.asr.vocabulary, ["大肥魚", "Jett", "初音ミク"]);
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.voice.enabled, false);
  assert.equal(def.voice.silenceMs, 1000);
  assert.equal(def.voice.maxSegmentSec, 30);
  assert.deepEqual(def.voice.wakeWords, []);
  assert.equal(def.voice.asr.provider, "sherpa");
  assert.equal(def.voice.tts.provider, "edge");
  assert.equal(def.voice.tts.voice, "zh-TW-HsiaoYuNeural");

  const custom = loadAppConfig({
    ...BASE_ENV,
    VOICE_ENABLED: "true",
    VOICE_SILENCE_MS: "1500",
    VOICE_MAX_SEGMENT_SEC: "45",
    VOICE_WAKE_WORDS: "大肥魚, 肥魚",
    TTS_VOICE: "zh-TW-YunJheNeural",
  });
  assert.equal(custom.voice.enabled, true);
  assert.equal(custom.voice.silenceMs, 1500);
  assert.equal(custom.voice.maxSegmentSec, 45);
  assert.deepEqual(custom.voice.wakeWords, ["大肥魚", "肥魚"]);
  assert.equal(custom.voice.tts.voice, "zh-TW-YunJheNeural");

  assert.throws(() => loadAppConfig({ ...BASE_ENV, VOICE_SILENCE_MS: "100" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VOICE_MAX_SEGMENT_SEC: "200" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, ASR_PROVIDER: "bad" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, TTS_PROVIDER: "bad" }), ConfigError);
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", ASR_PROVIDER: "openai" }),
    ConfigError,
  );
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", TTS_PROVIDER: "openai" }),
    ConfigError,
  );
});

test("loadAppConfig 解析 ASR_PROVIDER=sherpa-qwen3 與其模型目錄、語言預設", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.voice.asr.language, "zh");
  assert.equal(path.basename(def.voice.asr.modelDir), "sense-voice");
  assert.equal(path.basename(def.voice.asr.qwen3ModelDir), "qwen3-asr-0.6b");
  assert.equal(def.voice.asr.qwen3Hotwords, "", "未設定熱詞時維持空字串");

  const qwen3 = loadAppConfig({ ...BASE_ENV, ASR_PROVIDER: "Sherpa-Qwen3" });
  assert.equal(qwen3.voice.asr.provider, "sherpa-qwen3");
  assert.equal(qwen3.voice.asr.language, "auto", "Qwen3 未設定語言時應自動偵測");
  assert.equal(qwen3.voice.asr.threads, 4);

  const custom = loadAppConfig({
    ...BASE_ENV,
    ASR_PROVIDER: "sherpa-qwen3",
    ASR_LANGUAGE: "ja",
    ASR_THREADS: "6",
    ASR_QWEN3_MODEL_DIR: "data/models/my-qwen3",
  });
  assert.equal(custom.voice.asr.language, "ja");
  assert.equal(custom.voice.asr.threads, 6);
  assert.equal(path.basename(custom.voice.asr.qwen3ModelDir), "my-qwen3");

  const hot = loadAppConfig({ ...BASE_ENV, ASR_PROVIDER: "sherpa-qwen3", ASR_QWEN3_HOTWORDS: " 大肥魚 ，肥魚,,大肥魚 " });
  assert.equal(hot.voice.asr.qwen3Hotwords, "大肥魚,肥魚");

  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, ASR_PROVIDER: "sherpa-qwen3", ASR_LANGUAGE: "klingon" }),
    ConfigError,
  );
  // SenseVoice 不套用 Qwen3 的語言檢查
  assert.equal(loadAppConfig({ ...BASE_ENV, ASR_LANGUAGE: "klingon" }).voice.asr.language, "klingon");
});

test("toQwen3AsrHotwords 整理成半形逗號分隔字串，Qwen3 provider 原樣傳入 modelConfig（不載入真模型）", () => {
  assert.equal(toQwen3AsrHotwords(undefined), "");
  assert.equal(toQwen3AsrHotwords("  "), "");
  assert.equal(toQwen3AsrHotwords("大肥魚"), "大肥魚");
  assert.equal(toQwen3AsrHotwords(" 大肥魚 , 肥魚 ，Dafeiyu\n大肥魚,"), "大肥魚,肥魚,Dafeiyu");

  class ProbeQwen3 extends SherpaQwen3AsrProvider {
    hotwordsInModelConfig(): unknown {
      const modelConfig = this.buildModelConfig((relativePath) => relativePath) as { qwen3Asr: { hotwords: unknown } };
      return modelConfig.qwen3Asr.hotwords;
    }
  }
  const modelDir = path.join(os.tmpdir(), "dafeiyu-asr-model-does-not-exist");
  assert.equal(new ProbeQwen3({ modelDir }).hotwordsInModelConfig(), "", "未設定時維持現行的空字串");
  assert.equal(new ProbeQwen3({ modelDir, hotwords: "大肥魚， 肥魚" }).hotwordsInModelConfig(), "大肥魚,肥魚");
});

test("toQwen3AsrLanguage 將語言代碼對映為 Qwen3-ASR 的英文全名，auto 表示不指定", () => {
  assert.equal(toQwen3AsrLanguage(undefined), undefined);
  assert.equal(toQwen3AsrLanguage(""), undefined);
  assert.equal(toQwen3AsrLanguage(" AUTO "), undefined);
  assert.equal(toQwen3AsrLanguage("zh"), "Chinese");
  assert.equal(toQwen3AsrLanguage("EN"), "English");
  assert.equal(toQwen3AsrLanguage("ja"), "Japanese");
  assert.equal(toQwen3AsrLanguage("ko"), "Korean");
  assert.equal(toQwen3AsrLanguage("yue"), "Cantonese");
  assert.equal(toQwen3AsrLanguage("japanese"), "Japanese");
  assert.throws(() => toQwen3AsrLanguage("klingon"), /不支援語言/);
});

test("selectAsrModelSpec 依命令列參數或 ASR_PROVIDER 決定下載的模型", () => {
  assert.equal(selectAsrModelSpec(undefined, undefined).id, "sensevoice");
  assert.equal(selectAsrModelSpec(undefined, "sherpa").id, "sensevoice");
  assert.equal(selectAsrModelSpec(undefined, "openai").id, "sensevoice");
  assert.equal(selectAsrModelSpec(undefined, " Sherpa-Qwen3 ").id, "qwen3");
  assert.equal(selectAsrModelSpec("qwen3", "sherpa").id, "qwen3", "命令列參數優先於 ASR_PROVIDER");
  assert.equal(selectAsrModelSpec("sensevoice", "sherpa-qwen3").id, "sensevoice");
  assert.throws(() => selectAsrModelSpec("whisper", undefined), /未知的模型名稱/);

  const qwen3 = ASR_MODEL_SPECS.qwen3;
  assert.equal(qwen3.repo, QWEN3_ASR_MODEL_REPO);
  assert.equal(qwen3.baseUrl, `https://huggingface.co/${QWEN3_ASR_MODEL_REPO}/resolve/main`);
  assert.equal(qwen3.dirEnv, "ASR_QWEN3_MODEL_DIR");
  assert.equal(qwen3.defaultDir, "data/models/qwen3-asr-0.6b");
  assert.deepEqual([...qwen3.files].sort(), [
    "conv_frontend.onnx",
    "decoder.int8.onnx",
    "encoder.int8.onnx",
    "tokenizer/merges.txt",
    "tokenizer/tokenizer_config.json",
    "tokenizer/vocab.json",
  ]);
  assert.equal(ASR_MODEL_SPECS.sensevoice.repo, ASR_MODEL_REPO);
  assert.equal(ASR_MODEL_SPECS.sensevoice.dirEnv, "ASR_MODEL_DIR");

  // 來源標記比對可套用到 Qwen3 的 repo 與檔案清單；SenseVoice 的標記不會被誤認
  const files = [...QWEN3_ASR_MODEL_FILES];
  assert.equal(
    planAsrModelDownload({ marker: QWEN3_ASR_MODEL_REPO, existingFiles: files }, qwen3.repo, qwen3.files).upToDate,
    true,
  );
  assert.equal(
    planAsrModelDownload({ marker: ASR_MODEL_REPO, existingFiles: files }, qwen3.repo, qwen3.files).reason,
    "source-mismatch",
  );
  assert.equal(
    planAsrModelDownload(
      { marker: QWEN3_ASR_MODEL_REPO, existingFiles: files.filter((name) => name !== "decoder.int8.onnx") },
      qwen3.repo,
      qwen3.files,
    ).reason,
    "missing-files",
  );
});

test("createAsrProvider 依設定建立對應 provider，模型缺檔時提示正確的下載指令（不載入真模型）", async () => {
  const base = loadAppConfig(BASE_ENV).voice.asr;
  const missingDir = path.join(os.tmpdir(), "dafeiyu-asr-model-does-not-exist");

  assert.equal(createAsrProvider({ ...base, provider: "none" }), null);

  const senseVoice = createAsrProvider({ ...base, provider: "sherpa", modelDir: missingDir });
  assert.ok(senseVoice instanceof SherpaSenseVoiceAsrProvider);
  assert.equal(senseVoice.name, "sherpa-sensevoice");

  const qwen3 = createAsrProvider({ ...base, provider: "sherpa-qwen3", language: "auto", qwen3ModelDir: missingDir });
  assert.ok(qwen3 instanceof SherpaQwen3AsrProvider);
  assert.equal(qwen3.name, "sherpa-qwen3-asr");

  // 靜音在載入模型前就被過濾
  assert.equal(await qwen3.transcribe(Buffer.alloc(PCM_BYTES_PER_SECOND)), "");

  const tone = generateTestTonePcm(300, 0.2);
  await assert.rejects(() => qwen3.transcribe(tone), /npm run download:asr:qwen3/);
  await assert.rejects(() => senseVoice.transcribe(tone), /npm run download:asr 下載/);

  assert.throws(() => new SherpaQwen3AsrProvider({ modelDir: missingDir, language: "klingon" }), /不支援語言/);
});

test("ASR 純函式：降採樣、靜音過濾、WAV 封裝與標籤清理", () => {
  const silent = Buffer.alloc(PCM_BYTES_PER_SECOND);
  assert.equal(isSilenceOrNoise(silent), true);

  const tone = generateTestTonePcm(300, 0.2);
  assert.equal(isSilenceOrNoise(tone), false);

  const mono16 = downsample48kStereoTo16kMonoFloat32(tone);
  assert.equal(mono16.length, Math.floor(Math.floor(tone.length / 4) / 3));

  const wav = encodePcm16kMonoWav(mono16);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.length, 44 + mono16.length * 2);

  assert.equal(cleanTranscriptText("<|zh|><|NEUTRAL|>  早安  大肥魚 "), "早安 大肥魚");
});

test("TTS splitSpeechSentences 清理 Markdown／網址並切分短句", () => {
  const sentences = splitSpeechSentences(
    "**重點**：今天天氣不錯！詳細看 https://example.com/news 。\n```js\nconsole.log(1)\n```",
  );
  assert.equal(sentences.length, 3);
  assert.ok(!sentences.join(" ").includes("https://"));
  assert.ok(!sentences.join(" ").includes("**"));
  assert.match(sentences[2] ?? "", /程式碼省略/);
});

test("matchWakeWord 支援直聊模式與喚醒詞模式", () => {
  assert.equal(matchWakeWord("好", []).matched, false);
  assert.equal(matchWakeWord("今天天氣如何", []).matched, true);
  assert.equal(matchWakeWord("今天天氣如何", ["大肥魚", "肥魚"]).matched, false);
  assert.equal(matchWakeWord("欸肥魚你覺得呢", ["大肥魚", "肥魚"]).matched, true);
});

test("matchWakeWord 的字數門檻與喚醒詞比對忽略標點與空白，但回傳文字保留原樣", () => {
  assert.equal(matchWakeWord("嗯。", []).matched, false);
  assert.equal(matchWakeWord("好？", []).matched, false);
  assert.equal(matchWakeWord(" 。！？ ", []).matched, false);
  assert.equal(matchWakeWord("好啊。", []).matched, true);

  const english = matchWakeWord(" Hey, fish. What's up? ", ["hey fish"]);
  assert.equal(english.matched, true);
  assert.equal(english.text, "Hey, fish. What's up?");

  const chinese = matchWakeWord("大肥，魚，你覺得呢？", ["大肥魚"]);
  assert.equal(chinese.matched, true);
  assert.equal(chinese.text, "大肥，魚，你覺得呢？");

  assert.equal(matchWakeWord("Hey fish 在嗎", ["Hey, Fish!"]).matched, true);
  // 全形英數經 NFKC 後可比對
  assert.equal(matchWakeWord("Ｈｅｙ，ｆｉｓｈ！", ["hey fish"]).matched, true);
  // 英文單字之間保留空格：不可跨字誤命中
  assert.equal(matchWakeWord("if I should go", ["fish"]).matched, false);
  assert.equal(matchWakeWord("heyfish 在嗎", ["Hey, Fish!"]).matched, false);
  assert.equal(matchWakeWord("I like fish.", ["fish"]).matched, true);
  // 中英之間的空格會去掉
  assert.equal(matchWakeWord("大肥魚 stop", ["大肥魚stop"]).matched, true);

  // 單字喚醒詞加標點的迴歸
  assert.equal(matchWakeWord("今天吃魚。", ["魚"]).matched, true);
  assert.equal(matchWakeWord("魚。", ["魚"]).matched, false);
  // 純數字
  assert.equal(matchWakeWord("10。", []).matched, true);
  assert.equal(matchWakeWord("5。", []).matched, false);
  // 保留的空格不計入字數門檻
  assert.equal(matchWakeWord("a b", []).matched, true);
  assert.equal(matchWakeWord("a .", []).matched, false);
  // 日文：長音符不是標點、中點「・」視為標點
  assert.equal(matchWakeWord("コーヒー。", []).matched, true);
  assert.equal(matchWakeWord("はい。", []).matched, true);
  assert.equal(matchWakeWord("い。", []).matched, false);
  assert.equal(matchWakeWord("ハロー・ワールド。", ["ハローワールド"]).matched, true);
  assert.equal(matchWakeWord("ねえ、さかな、聞いて。", ["ねえさかな"]).matched, true);
  assert.equal(matchWakeWord("今天天氣如何。", ["大肥魚"]).matched, false);
  // 只有標點的喚醒詞正規化後為空，不可變成「全部命中」
  assert.equal(matchWakeWord("今天天氣如何。", ["，", " "]).matched, false);
});

test("planAsrModelDownload 只在來源標記相符且檔案齊全時略過下載", () => {
  const allFiles = [...ASR_MODEL_FILES];
  assert.equal(ASR_MODEL_REPO, "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17");
  assert.equal(ASR_MODEL_BASE_URL, `https://huggingface.co/${ASR_MODEL_REPO}/resolve/main`);

  assert.deepEqual(planAsrModelDownload({ marker: `${ASR_MODEL_REPO}\n`, existingFiles: allFiles }), {
    upToDate: true,
    reason: "up-to-date",
  });
  // 舊版下載腳本不寫標記：檔案都在也要視為舊模型重新下載
  assert.deepEqual(planAsrModelDownload({ marker: null, existingFiles: allFiles }), {
    upToDate: false,
    reason: "missing-marker",
  });
  assert.equal(planAsrModelDownload({ marker: "  \n", existingFiles: allFiles }).reason, "missing-marker");
  assert.deepEqual(
    planAsrModelDownload({
      marker: "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
      existingFiles: allFiles,
    }),
    { upToDate: false, reason: "source-mismatch" },
  );
  assert.deepEqual(planAsrModelDownload({ marker: ASR_MODEL_REPO, existingFiles: ["tokens.txt"] }), {
    upToDate: false,
    reason: "missing-files",
  });
  assert.equal(planAsrModelDownload({ marker: null, existingFiles: [] }).upToDate, false);
});

test("VoiceChatPipeline 按句合成播音，且插話時立即中止並丟棄過期生成", async () => {
  const playedSentences: string[] = [];
  let stopCount = 0;
  let releaseFirstLlm: ((text: string) => void) | undefined;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave() {
      return true;
    },
    stopPlayback() {
      stopCount += 1;
      return true;
    },
    playTestTone() {
      return true;
    },
    async playPcmAndWait(_guildId, pcm, signal) {
      if (signal?.aborted) return false;
      playedSentences.push(pcm.toString("utf8"));
      return true;
    },
    getStatus() {
      return {
        guildId: "g1",
        channelId: "vc1",
        channelName: "語音房",
        connected: true,
        listening: true,
        playing: false,
        daveEnabled: true,
      };
    },
    handleBotVoiceStateUpdate() {
      // noop
    },
    destroyAll() {
      // noop
    },
  };

  let llmCount = 0;
  const fakeReplier: Replier = {
    async reply(_ch, text) {
      llmCount += 1;
      if (llmCount === 1) {
        return new Promise<string>((resolve) => {
          releaseFirstLlm = resolve;
        });
      }
      assert.match(text, /第二個問題/);
      return "新回答第一句。新回答第二句！";
    },
    resetChannel() {
      // noop
    },
  };

  let asrCall = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: fakeReplier,
    asr: {
      name: "fake-asr",
      async transcribe() {
        asrCall += 1;
        return asrCall === 1 ? "第一個問題" : "第二個問題";
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    onLog: () => undefined,
  });

  const makeSeg = (): VoiceSegment => ({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "阿明",
    pcm48kStereo: generateTestTonePcm(400, 0.2),
    durationMs: 400,
    startedAt: 0,
    endedAt: 400,
  });

  // 送入第一個問題（卡在 LLM 等待）
  const p1 = pipeline.handleSpeechSegment(makeSeg());
  await new Promise((r) => setTimeout(r, 10));

  // 在第一個還沒回完時插話第二個問題
  const p2 = pipeline.handleSpeechSegment(makeSeg());
  await p2;

  // 即使第一個慢吞吞終於回傳，也應該被直接丟棄不播音
  releaseFirstLlm?.("這句是過期舊回答，絕不該被播出來。");
  await p1;

  assert.ok(stopCount >= 2);
  assert.deepEqual(playedSentences, ["新回答第一句。", "新回答第二句！"]);

  // 測試 /voice-preview 試聽指定聲線
  playedSentences.length = 0;
  const previewed = await pipeline.previewVoices("g1", "zh-CN-YunxiNeural");
  assert.equal(previewed.played.length, 1);
  assert.equal(previewed.failed.length, 0);
  assert.match(previewed.played[0] ?? "", /雲希/);
  assert.equal(playedSentences.length, 1);
});

test("OpenAiAsrProvider 與 OpenAiTtsProvider 錯誤時遮蔽 API 金鑰", async () => {
  const secret = "sk-voice-secret-999";
  const failFetch: typeof fetch = async () => new Response(`bad key ${secret}`, { status: 401 });

  const asr = new OpenAiAsrProvider(
    { apiUrl: "https://example.com/v1/audio/transcriptions", model: "whisper-1", apiKey: secret, timeoutMs: 3000 },
    failFetch,
  );
  await assert.rejects(
    () => asr.transcribe(generateTestTonePcm(300, 0.2)),
    (err: unknown) => err instanceof Error && !err.message.includes(secret) && err.message.includes("***"),
  );

  const tts = new OpenAiTtsProvider(
    { apiUrl: "https://example.com/v1/audio/speech", model: "tts-1", voice: "alloy", apiKey: secret, timeoutMs: 3000 },
    failFetch,
    async (b) => b,
  );
  await assert.rejects(
    () => tts.synthesizeToPcm48k("測試"),
    (err: unknown) => err instanceof Error && !err.message.includes(secret) && err.message.includes("***"),
  );
});

test("VoiceChatPipeline 插話中止背景預合成 TTS 時，即使拋出非 AbortError 也不會觸發 unhandledRejection", async () => {
  let unhandled: unknown = null;
  const onUnhandled = (reason: unknown): void => {
    unhandled = reason;
  };
  process.on("unhandledRejection", onUnhandled);

  let releasePlay: ((ok: boolean) => void) | undefined;
  let ttsCalls = 0;

  const fakeVoice: VoicePlaybackTarget = {
    stopPlayback() {
      releasePlay?.(false);
    },
    playPcmAndWait(_guildId, _pcm, signal) {
      return new Promise<boolean>((resolve) => {
        releasePlay = resolve;
        signal?.addEventListener("abort", () => resolve(false), { once: true });
      });
    },
  };

  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply() {
        return "第一句正在播放。第二句背景預合成。";
      },
      resetChannel() {
        // noop
      },
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return "你好";
      },
    },
    tts: {
      name: "fake-edge-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      synthesizeToPcm48k(text, opts) {
        ttsCalls += 1;
        if (ttsCalls === 1) return Promise.resolve(Buffer.from(text, "utf8"));
        // 模擬 msedge-tts 在 close() 時拋出普通 Error 而非 AbortError
        return new Promise<Buffer>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(new Error("Stream closed before the synthesis completed (no turn.end received).")),
            { once: true },
          );
        });
      },
    },
    onLog: () => undefined,
  });

  try {
    const run = pipeline.handleSpeechSegment({
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      pcm48kStereo: generateTestTonePcm(400, 0.2),
      durationMs: 400,
      startedAt: 0,
      endedAt: 400,
    });
    await new Promise((r) => setTimeout(r, 20));
    pipeline.cancelGuild("g1");
    await run;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled, null, "不應有任何未處理的 Promise 拒絕");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("isExplicitInterrupt 與 formatVoiceBatchPrompt 正確分辨打斷詞並依開口時間排序多人對話", () => {
  assert.equal(isExplicitInterrupt("哈哈哈好笑", []), false);
  assert.equal(isExplicitInterrupt("欸等一下", []), true);
  assert.equal(isExplicitInterrupt("大肥魚停一下", ["大肥魚"]), true);
  assert.equal(isExplicitInterrupt("普通聊天", ["大肥魚"]), false);
  // 通用版 SenseVoice 會輸出標點：比對前兩邊都去掉標點與空白
  assert.equal(isExplicitInterrupt("欸，等一下！", []), true);
  assert.equal(isExplicitInterrupt("等一，下。", []), true);
  assert.equal(isExplicitInterrupt("Hey, fish!", ["hey fish"]), true);
  assert.equal(isExplicitInterrupt("Stop. Now.", [], ["stop now"]), true);
  assert.equal(isExplicitInterrupt("。？！ ", ["大肥魚"]), false);
  assert.equal(isExplicitInterrupt("普通聊天。", ["大肥魚"], ["，"]), false);
  // 英文跨字不誤命中
  assert.equal(isExplicitInterrupt("we must open it", [], ["stop"]), false);
  assert.equal(isExplicitInterrupt("if I should go", ["fish"], []), false);
  assert.equal(isExplicitInterrupt("Please stop!", [], ["stop"]), true);
  assert.equal(isExplicitInterrupt("ちょっと・待って。", [], ["ちょっと待って"]), true);

  const single = formatVoiceBatchPrompt([
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      text: "今晚吃什麼",
      startedAt: 100,
      endedAt: 500,
      asrMs: 120,
    },
  ]);
  assert.equal(single.speakerLabel, "NICK");
  assert.equal(single.overlaySpeaker, "NICK");
  assert.equal(single.overlayUserText, "今晚吃什麼");
  assert.equal(single.userPrompt, "今晚吃什麼", "使用者內容只含發言，不含風格指示");
  assert.equal(single.replySpeaker, "NICK");
  assert.equal(single.userTurns, undefined);
  assert.match(single.styleInstruction, /語音頻道對話中/);
  assert.deepEqual(single.speakerNames, ["NICK"]);

  const multi = formatVoiceBatchPrompt([
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u2",
      speaker: "小明",
      text: "我比較想吃燒肉",
      startedAt: 250,
      endedAt: 600,
      asrMs: 90,
    },
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      text: "今晚想吃拉麵",
      startedAt: 100,
      endedAt: 700,
      asrMs: 150,
    },
  ]);
  assert.equal(multi.speakerLabel, "NICK、小明");
  assert.equal(multi.overlaySpeaker, "");
  assert.equal(multi.maxAsrMs, 150);
  assert.deepEqual(multi.userTurns, ["NICK：今晚想吃拉麵", "小明：我比較想吃燒肉"]);
  assert.equal(multi.replySpeaker, undefined, "多人時不再由 ChatEngine 加上合併的發話者前綴");
  assert.equal(multi.userPrompt, "NICK：今晚想吃拉麵\n小明：我比較想吃燒肉");
  assert.ok(!multi.userPrompt.includes("["), "使用者內容不應出現方括號名字");
  assert.match(multi.styleInstruction, /多人對話中.*直接用名字稱呼對方/);
  assert.ok(!multi.styleInstruction.includes("[名字"), "風格指示不應含方括號標記的否定句");
  assert.deepEqual(multi.speakerNames, ["NICK", "小明"]);
  assert.equal(multi.overlayUserText, "NICK：今晚想吃拉麵\n小明：我比較想吃燒肉");
});

test("formatVoiceBatchPrompt 同一人多段片段以「，」串接，多人則同一人連續發言合併並列出完整名單", () => {
  const base = { guildId: "g1", channelId: "vc1", endedAt: 0, asrMs: 50 };
  const sameSpeaker = formatVoiceBatchPrompt([
    { ...base, userId: "u1", speaker: "NICK", text: "等等", startedAt: 200 },
    { ...base, userId: "u1", speaker: "NICK", text: "我想問一下", startedAt: 100 },
  ]);
  assert.equal(sameSpeaker.userPrompt, "我想問一下，等等");
  assert.equal(sameSpeaker.combinedText, "我想問一下，等等");
  assert.equal(sameSpeaker.replySpeaker, "NICK");
  assert.equal(sameSpeaker.userTurns, undefined);
  assert.equal(sameSpeaker.speakerLabel, "NICK");
  assert.match(sameSpeaker.styleInstruction, /語音頻道對話中/);
  assert.ok(!sameSpeaker.userPrompt.includes("語音頻道"));

  const crowd = formatVoiceBatchPrompt([
    { ...base, userId: "u1", speaker: "NICK", text: "早安", startedAt: 100 },
    { ...base, userId: "u1", speaker: "NICK", text: "大家好", startedAt: 150 },
    { ...base, userId: "u2", speaker: "小明", text: "早啊", startedAt: 200 },
    { ...base, userId: "u3", speaker: "阿華:\n", text: "嗨", startedAt: 300 },
    { ...base, userId: "u4", speaker: "小美", text: "安安", startedAt: 400 },
    { ...base, userId: "u1", speaker: "NICK", text: "吃飯了嗎", startedAt: 500 },
  ]);
  assert.deepEqual(crowd.userTurns, [
    "NICK：早安，大家好",
    "小明：早啊",
    "阿華：嗨",
    "小美：安安",
    "NICK：吃飯了嗎",
  ]);
  assert.equal(crowd.replySpeaker, undefined);
  assert.deepEqual(crowd.speakerNames, ["NICK", "小明", "阿華", "小美"]);
  assert.match(crowd.speakerLabel, /等$/);
  for (const turn of crowd.userTurns ?? []) {
    assert.ok(!turn.includes("[") && !turn.includes("語音頻道"));
  }
});

test("unwrapSpeakerBrackets 拆除方括號名字、移除複誦與情境摘要，且不誤傷保留標記與一般括號", () => {
  const names = ["NICK", "小明", "大肥魚", "大肥鱼"];
  assert.equal(unwrapSpeakerBrackets("[NICK] 早～[小明] 你也早", names), "NICK 早～小明 你也早");
  assert.equal(unwrapSpeakerBrackets("[NICK, 小明] 早安～", names), "NICK、小明 早安～");
  assert.equal(unwrapSpeakerBrackets("[NICK]、[小明] 早", names), "NICK、小明 早");
  assert.equal(unwrapSpeakerBrackets("［NICK］早", names), "NICK早");
  assert.equal(unwrapSpeakerBrackets("【NICK】早", names), "NICK早");
  assert.equal(unwrapSpeakerBrackets("[nick] 早", names), "nick 早");
  assert.equal(unwrapSpeakerBrackets("[大肥魚] 好啦好啦", names), "好啦好啦");
  assert.equal(unwrapSpeakerBrackets("[大肥鱼]好啦", ["NICK"]), "好啦");
  assert.equal(unwrapSpeakerBrackets("[NICK：早安]\n早啊～", names), "早啊～");
  assert.equal(unwrapSpeakerBrackets("[NICK: hi]\n[小明：哈囉]\n大家早安！", names), "大家早安！");
  assert.equal(unwrapSpeakerBrackets("[NICK 输牌了, 小明 甩锅] 欸不是我", names), "欸不是我");
  assert.equal(unwrapSpeakerBrackets("欸 [NICK 输牌了] 不是我", names), "欸 不是我");
  assert.equal(unwrapSpeakerBrackets("[ja]こんにちは[/ja]早安", names), "[ja]こんにちは[/ja]早安");
  assert.equal(unwrapSpeakerBrackets("[live2d:smile] 嗨", names), "[live2d:smile] 嗨");
  assert.equal(unwrapSpeakerBrackets("[mood:開心] 嗨", names), "[mood:開心] 嗨");
  assert.equal(unwrapSpeakerBrackets("[笑] 你好", names), "[笑] 你好");
  assert.equal(unwrapSpeakerBrackets("看這個 [NICK](https://x)", names), "看這個 [NICK](https://x)");
  assert.equal(
    unwrapSpeakerBrackets("[ja]こんにちは[/ja][JA] 你好", ["ja", "NICK"]),
    "[ja]こんにちは[/ja][JA] 你好",
    "與語系標記同名的發話者不應被當成名字處理",
  );
  assert.equal(unwrapSpeakerBrackets("[大肥魚]", names), "[大肥魚]", "清除後為空時回傳原文");
  assert.equal(unwrapSpeakerBrackets("[NICK：早安]", names), "[NICK：早安]");
  assert.equal(unwrapSpeakerBrackets("沒有任何括號", names), "沒有任何括號");
  assert.equal(unwrapSpeakerBrackets("[大肥魚] 好", ["NICK"]), "好", "大肥魚自己的名字預設即視為已知");
  assert.equal(
    unwrapSpeakerBrackets("a\u0000b [大肥魚] 好", ["NICK"]),
    "a\u0000b 好",
    "輸入中的控制字元不應與移除機制衝突",
  );
  assert.equal(unwrapSpeakerBrackets("早 [NICK：早安]\n下一行", names), "早\n下一行");
});

test("voiceSpeakerName 將暱稱中的方括號換成空白，輸入不會自帶方括號且仍能比對回覆", () => {
  assert.equal(voiceSpeakerName("[NICK]"), "NICK");
  assert.equal(voiceSpeakerName("【公會】 小明"), "公會 小明");
  assert.equal(voiceSpeakerName("阿華:\n"), "阿華");
  const base = { guildId: "g1", channelId: "vc1", endedAt: 0, asrMs: 10 };
  const batch = formatVoiceBatchPrompt([
    { ...base, userId: "u1", speaker: "[NICK]", text: "hi", startedAt: 100 },
    { ...base, userId: "u2", speaker: "小明", text: "早", startedAt: 200 },
  ]);
  assert.deepEqual(batch.userTurns, ["NICK：hi", "小明：早"]);
  assert.deepEqual(batch.speakerNames, ["NICK", "小明"]);
  assert.equal(unwrapSpeakerBrackets("[NICK] 早", batch.speakerNames), "NICK 早");
});

test("VoiceChatPipeline 多人同時說話時合併成一輪按開口時間回覆，不互砍也無多餘等待", async () => {
  const llmCalls: Array<{
    text: string;
    speaker: string | undefined;
    userTurns: readonly string[] | undefined;
    extraSystemPrompt: string | readonly string[] | undefined;
    turnContext: readonly (string | undefined)[] | undefined;
    turnContextTail: ReplyContext["turnContextTail"];
    cleaned: string | undefined;
  }> = [];
  const played: string[] = [];
  let releaseAsrA: ((text: string) => void) | undefined;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    async playPcmAndWait(_g, pcm) {
      played.push(pcm.toString("utf8"));
      return true;
    },
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  let asrIdx = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text, speaker, opts) {
        llmCalls.push({
          text,
          speaker,
          userTurns: opts?.userTurns,
          extraSystemPrompt: opts?.extraSystemPrompt,
          turnContext: opts?.turnContext?.map((section) => section.text),
          turnContextTail: opts?.turnContextTail,
          cleaned: opts?.onRawReply?.("[NICK, 小明] 那就猜拳啦！[大肥魚] 我當裁判"),
        });
        return "NICK想吃拉麵、小明想吃燒肉，那就猜拳啦！";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      transcribe() {
        asrIdx += 1;
        if (asrIdx === 1) {
          // A 的 ASR 稍慢，模擬多人同時收尾時序交錯
          return new Promise<string>((resolve) => {
            releaseAsrA = resolve;
          });
        }
        return Promise.resolve("我比較想吃燒肉");
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    multiSpeakerCoalesceMs: 300,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // A 先開口（startedAt=100）但 ASR 較慢；B 晚一點開口（startedAt=200）但 ASR 先結束
  const pA = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  const pB = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 200,
    endedAt: 500,
  });
  await pB;
  // B 完成時因 A 的 ASR 還在進行中，應先暫緩等待合併，尚未送 LLM
  assert.equal(llmCalls.length, 0);

  // A 完成 ASR 後，兩者立刻合併送出單一次 LLM 並按開口時間排序
  releaseAsrA?.("今晚想吃拉麵");
  await pA;

  assert.equal(llmCalls.length, 1);
  assert.equal(llmCalls[0]?.speaker, undefined, "多人時不帶合併的發話者前綴");
  assert.deepEqual(llmCalls[0]?.userTurns, ["NICK：今晚想吃拉麵", "小明：我比較想吃燒肉"]);
  assert.ok(!llmCalls[0]!.text.includes("語音頻道"), "使用者內容不應含風格指示");
  const extra = llmCalls[0]!.extraSystemPrompt;
  assert.ok(Array.isArray(extra), "extraSystemPrompt 應以陣列分段傳入");
  assert.equal((extra as readonly string[])[0], VOICE_ASR_NOTE, "多人語音回覆的第一段應為語音辨識提醒");
  // 風格指示會隨單人／多人切換，不放 system：改放「本輪脈絡」最後一段，緊貼生成位置
  assert.ok(
    !(extra as readonly string[]).some((part) => part.includes("語音頻道")),
    "extraSystemPrompt 不應含每輪變動的風格指示",
  );
  assert.equal(llmCalls[0]!.turnContext, undefined, "沒有旁聽／文字銜接／活動脈絡時不帶 turnContext");
  const tail = llmCalls[0]!.turnContextTail ?? [];
  assert.equal(tail.length, 1);
  assert.equal(tail[0]!.always, true, "風格指示每輪都送");
  assert.match(tail[0]!.text ?? "", /語音頻道多人對話中.*直接用名字稱呼對方/);
  assert.match(tail[0]!.text ?? "", /聽錯的字照上下文用正確字回/);
  assert.equal(llmCalls[0]!.cleaned, "NICK、小明 那就猜拳啦！我當裁判");
  assert.equal(played.length, 1);
});

test("VoiceChatPipeline 播音時他人順口搭話不中斷、播完接續回；喊打斷詞則立即插話", async () => {
  const llmInputs: string[] = [];
  const played: string[] = [];
  let releaseFirstPlay: ((ok: boolean) => void) | undefined;
  let playIndex = 0;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback() {
      releaseFirstPlay?.(false);
      return true;
    },
    playTestTone: () => true,
    playPcmAndWait(_g, pcm, signal) {
      playIndex += 1;
      const text = pcm.toString("utf8");
      if (playIndex === 1) {
        return new Promise<boolean>((resolve) => {
          releaseFirstPlay = (ok) => {
            if (ok) played.push(text);
            resolve(ok);
          };
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
      }
      played.push(text);
      return Promise.resolve(true);
    },
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const scripts = ["你覺得這場能贏嗎", "哈哈哈我也覺得", "大肥魚等一下先別說了"];
  let idx = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text) {
        llmInputs.push(text);
        return `回第${llmInputs.length}輪`;
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return scripts[idx++] ?? "";
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    multiSpeakerCoalesceMs: 50,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // 1. NICK 發問，進入第一輪播音中
  const p1 = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(llmInputs.length, 1);

  // 2. 播音進行中，小明順口搭話（未含打斷詞）：不中斷第一輪
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 500,
    endedAt: 800,
  });
  assert.equal(llmInputs.length, 1, "未含打斷詞不應中途打斷正在播音的第一輪");

  // 3. 第一輪正常播完後，應自動接續回應小明剛才那句
  releaseFirstPlay?.(true);
  await p1;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(llmInputs.length, 2);
  assert.match(llmInputs[1] ?? "", /哈哈哈我也覺得/);
  assert.deepEqual(played, ["回第1輪", "回第2輪"]);

  // 4. 再測：明確喊出打斷詞時會立刻中斷正在播音的上一輪
  scripts.push("再問一題", "大肥魚停一下換我");
  idx = 3;
  playIndex = 0; // 讓下一次播音卡在 gate
  const p4 = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1500,
    endedAt: 1800,
  });
  await new Promise((r) => setTimeout(r, 20));
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1600,
    endedAt: 1900,
  });
  await p4;
  assert.match(llmInputs[llmInputs.length - 1] ?? "", /大肥魚停一下換我/);
});

test("VoiceChatPipeline 另一人持續講話超過聚合上限時，先回已說完的人不無限等待", async () => {
  const llmCalls: string[] = [];
  let activeCount = 1; // 模擬另一個人還在長篇大論

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => activeCount,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text) {
        llmCalls.push(text);
        return "先回你這句";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return "我先問完了";
      },
    },
    tts: null,
    multiSpeakerCoalesceMs: 40,
    onLog: () => undefined,
  });

  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: generateTestTonePcm(300, 0.2),
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  // 當下因為另一個人還在說話，先暫緩等待
  assert.equal(llmCalls.length, 0);

  // 超過 40ms 上限後，即使另一個人還在講話也應自動先回 NICK
  // 輪詢而非固定等待：機器忙碌時上限計時器會晚到。activeCount 保持 1，確認是靠上限放行
  for (let i = 0; i < 1000 && llmCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  activeCount = 0;
  assert.equal(llmCalls.length, 1);
  assert.match(llmCalls[0] ?? "", /我先問完了/);
});

test("VoiceChatPipeline 喚醒詞模式保留近 2 分鐘旁聽脈絡，並可由 clearGuildContext 清除", async () => {
  // 依實際送給模型的先後順序攤平：extraSystemPrompt（system）→ turnContext → turnContextTail（本輪脈絡）
  const capturedExtraPrompts: Array<readonly string[]> = [];
  const capturedSystemParts: Array<readonly string[]> = [];
  const capturedTurnContext: Array<readonly string[]> = [];
  const cleanedReplies: Array<string | undefined> = [];
  const ambientBlock = (parts: readonly string[] | undefined): string =>
    parts?.find((part) => part.includes("剛才語音頻道大家聊到的背景")) ?? "";
  let fakeNow = 10_000;
  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const lines = [
    "欸我剛剛抽卡大保底才中",
    "你好非喔哈哈",
    "大肥魚你幫我安慰一下他",
    "這句會被重設清掉",
    "大肥魚嗨",
  ];
  let i = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, _text, _speaker, opts) {
        const extra = opts?.extraSystemPrompt;
        const systemParts = typeof extra === "string" ? [extra] : (extra ?? []);
        const isText = (part: string | undefined): part is string => Boolean(part);
        const turnParts = (opts?.turnContext ?? []).map((section) => section.text).filter(isText);
        const tailParts = (opts?.turnContextTail ?? []).map((section) => section.text).filter(isText);
        capturedSystemParts.push(systemParts);
        capturedTurnContext.push(turnParts);
        capturedExtraPrompts.push([...systemParts, ...turnParts, ...tailParts]);
        cleanedReplies.push(opts?.onRawReply?.("[NICK] 你也別難過啦"));
        return "拍拍你啦";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return lines[i++] ?? "";
      },
    },
    tts: null,
    wakeWords: ["大肥魚"],
    now: () => fakeNow,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // 兩句未喊喚醒詞的聊天進入旁聽緩衝，不觸發 LLM
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  fakeNow += 2000;
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 500,
    endedAt: 800,
  });
  assert.equal(capturedExtraPrompts.length, 0);

  // 第三句喊到喚醒詞：附帶剛才旁聽背景
  fakeNow += 2000;
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 900,
    endedAt: 1200,
  });
  assert.equal(capturedExtraPrompts.length, 1);
  assert.match(ambientBlock(capturedExtraPrompts[0]), /NICK：欸我剛剛抽卡大保底才中/);
  assert.match(ambientBlock(capturedExtraPrompts[0]), /小明：你好非喔哈哈/);
  assert.equal(cleanedReplies[0], "NICK 你也別難過啦", "旁聽背景中的發話者名字也應能被拆除方括號");

  // 清除後不再殘留舊旁聽
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1500,
    endedAt: 1800,
  });
  pipeline.clearGuildContext("g1");
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 2000,
    endedAt: 2300,
  });
  assert.equal(capturedExtraPrompts.length, 2);
  assert.equal(ambientBlock(capturedExtraPrompts[1]), "", "清除後不應再附旁聽背景");
  assert.match(capturedExtraPrompts[1]?.at(-1) ?? "", /語音頻道對話中/, "仍應附上語音回覆風格指示");
  assert.match(capturedExtraPrompts[1]?.at(-1) ?? "", /聽錯的字照上下文用正確字回/);
  // 單人語音回覆：不論有無旁聽背景，第一段都是語音辨識提醒，最後一段仍是風格指示
  assert.equal(capturedExtraPrompts[0]?.[0], VOICE_ASR_NOTE);
  assert.equal(capturedExtraPrompts[1]?.[0], VOICE_ASR_NOTE);
  assert.match(capturedExtraPrompts[0]?.at(-1) ?? "", /語音頻道對話中/);
  assert.match(ambientBlock(capturedExtraPrompts[0]), /語音辨識稿，可能有錯字/);
  // 旁聽背景每輪都不同：放「本輪脈絡」而非 system；system 段落在有無旁聽時完全相同
  assert.match(ambientBlock(capturedTurnContext[0]), /NICK：欸我剛剛抽卡大保底才中/);
  assert.equal(ambientBlock(capturedSystemParts[0]), "");
  assert.deepEqual(capturedSystemParts[0], capturedSystemParts[1]);
  assert.deepEqual(capturedSystemParts[0], [VOICE_ASR_NOTE]);
});

test("VoiceChatPipeline 搭配真實 ChatEngine：多人發言分段送出，方括號名字在 TTS 與短期歷史前即被清除", async () => {
  const completerCalls: ChatMessage[][] = [];
  const engine = new ChatEngine({
    persona: "你是大肥魚",
    completer: {
      async complete(messages: ChatMessage[]) {
        // 在呼叫當下複製，之後才能驗證引擎沒有回頭修改已送出的內容。
        completerCalls.push(structuredClone(messages));
        return completerCalls.length === 1 ? "[NICK] 早～[小明] 你也早" : `好喔${completerCalls.length}`;
      },
    },
    contextTokens: 4000,
    maxOutputTokens: 200,
    historyMaxMessages: 20,
    queueMaxPending: 10,
  });
  const ttsInputs: string[] = [];
  let activeCount = 1;
  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => activeCount,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };
  const scripts = ["早安", "早啊大肥魚", "再來一句", "最後一句"];
  let idx = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: engine,
    asr: {
      name: "fake-asr",
      async transcribe() {
        return scripts[idx++] ?? "";
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        ttsInputs.push(text);
        return Buffer.from(text, "utf8");
      },
    },
    multiSpeakerCoalesceMs: 500,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // 暱稱自帶方括號的 [NICK] 先開口，小明還在講話所以先暫緩合併
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "[NICK]",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  assert.equal(completerCalls.length, 0);
  activeCount = 0;
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 200,
    endedAt: 500,
  });

  assert.equal(completerCalls.length, 1);
  const first = completerCalls[0]!;
  assert.equal(first[0]!.role, "system");
  assert.ok(first[0]!.content.includes(VOICE_ASR_NOTE), "送給 LLM 的 system 內容應包含語音辨識提醒");
  assert.ok(!first[0]!.content.includes("語音頻道"), "system 不應含會隨單人／多人切換的風格指示");
  // 風格指示改放「本輪脈絡」：排在近期對話之後、本輪發言之前，且不寫入短期歷史
  assert.equal(first[1]!.role, "user");
  assert.ok(first[1]!.content.startsWith(TURN_CONTEXT_HEADER));
  assert.match(first[1]!.content, /語音頻道多人對話中.*直接用名字稱呼對方/);
  assert.deepEqual(
    first.slice(2).map((m) => [m.role, m.content]),
    [
      ["user", "NICK：早安"],
      ["user", "小明：早啊大肥魚"],
    ],
  );
  assert.equal(ttsInputs.join(""), "NICK 早～小明 你也早");

  // 下一輪送出的短期歷史中，助理回覆已是清除方括號後的版本
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "[NICK]",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1000,
    endedAt: 1300,
  });
  assert.equal(completerCalls.length, 2);
  const second = completerCalls[1]!;
  // 多人 → 單人切換：上一輪送出的整份 prompt 原封不動，只往後追加 回覆 → 本輪脈絡 → 本輪發言
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(
    second.slice(first.length).map((m) => [m.role, m.content]),
    [
      ["assistant", "NICK 早～小明 你也早"],
      ["user", second.at(-2)!.content],
      ["user", "NICK：再來一句"],
    ],
  );
  assert.ok(second.at(-2)!.content.startsWith(TURN_CONTEXT_HEADER));
  assert.match(second.at(-2)!.content, /（語音頻道對話中，/);
  assert.ok(!second.at(-2)!.content.includes("多人對話"));

  // 第三輪仍是前一輪的逐字延伸；語音沒有訊息 ID，純追加
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "[NICK]",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 2000,
    endedAt: 2300,
  });
  assert.equal(completerCalls.length, 3);
  const third = completerCalls[2]!;
  assert.deepEqual(third.slice(0, second.length), second);
  assert.deepEqual(third[second.length], { role: "assistant", content: "好喔2" });
  assert.equal(third.at(-1)!.content, "NICK：最後一句");
  // 送給引擎的發言與風格指示仍是 formatVoiceBatchPrompt 的輸出，未被改寫
  const single = formatVoiceBatchPrompt([
    { guildId: "g1", channelId: "vc1", userId: "u1", speaker: "[NICK]", text: "最後一句", startedAt: 2000, endedAt: 2300, asrMs: 0 },
  ]);
  assert.equal(third.at(-1)!.content, `${single.replySpeaker}：${single.userPrompt}`);
  assert.equal(third.at(-2)!.content, `${TURN_CONTEXT_HEADER}\n\n${single.styleInstruction}`);
});

test("VoiceChatPipeline：promptCacheLayout=false 時所有段落依舊順序放在 extraSystemPrompt", async () => {
  const captured: Array<{
    extra: readonly string[];
    turnContext: unknown;
    turnContextTail: unknown;
  }> = [];
  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };
  const run = async (promptCacheLayout: boolean | undefined): Promise<void> => {
    const pipeline = new VoiceChatPipeline({
      voice: fakeVoice,
      replier: {
        async reply(_ch, _text, _speaker, opts) {
          const extra = opts?.extraSystemPrompt;
          captured.push({
            extra: typeof extra === "string" ? [extra] : (extra ?? []),
            turnContext: opts?.turnContext?.map((section) => section.text),
            turnContextTail: opts?.turnContextTail?.map((section) => section.text),
          });
          return "好喔";
        },
        resetChannel: () => undefined,
      },
      asr: {
        name: "fake-asr",
        async transcribe() {
          return "今天吃什麼";
        },
      },
      tts: null,
      getGuildPersonaSection: () => "【伺服器人設】",
      getActivityContext: () => "【成員活動】",
      getRecentTextContext: () => ({ systemNote: "【文字頻道銜接】" }),
      ...(promptCacheLayout === undefined ? {} : { promptCacheLayout }),
      onLog: () => undefined,
    });
    await pipeline.handleSpeechSegment({
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      pcm48kStereo: generateTestTonePcm(300, 0.2),
      durationMs: 300,
      startedAt: 100,
      endedAt: 400,
    });
  };
  await run(false);
  await run(undefined);
  const style = formatVoiceBatchPrompt([
    { guildId: "g1", channelId: "vc1", userId: "u1", speaker: "NICK", text: "今天吃什麼", startedAt: 100, endedAt: 400, asrMs: 0 },
  ]).styleInstruction;
  // 舊配置：語音辨識提醒 → 人設 → 文字銜接 → 活動感知 → 風格指示，全部在 system
  assert.deepEqual(captured[0]!.extra, [VOICE_ASR_NOTE, "【伺服器人設】", "【文字頻道銜接】", "【成員活動】", style]);
  assert.equal(captured[0]!.turnContext, undefined);
  assert.equal(captured[0]!.turnContextTail, undefined);
  // 預設（快取友善）：system 只留固定段落，變動段落進本輪脈絡，風格指示在最後
  assert.deepEqual(captured[1]!.extra, [VOICE_ASR_NOTE, "【伺服器人設】"]);
  assert.deepEqual(captured[1]!.turnContext, ["【文字頻道銜接】", "【成員活動】"]);
  assert.deepEqual(captured[1]!.turnContextTail, [style]);
});
