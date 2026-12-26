import { VOCAL_FRAME_MS } from "../voice/vocal-envelope.js";
import { actionKey, buildActions, overlayBehavior, type ActionLibrary } from "../live2d/actions.js";
import type { Behavior } from "../live2d/behavior.js";
import type { OverlayState, OverlayUpdate } from "../live2d/overlay.js";
import {
  computeMouthOpenFromPcm, mouthFromLevel,
  resolveBuiltinGesture,
} from "../live2d/vts.js";
import { PCM_BYTES_PER_SECOND } from "../voice/voice.js";
import type { SongPerformance } from "../voice/song-performance.js";
import type { LyricLine } from "../voice/song-lyrics.js";
import type { ActivityModelCatalog } from "./model-catalog.js";

const DEFAULT_LIPSYNC_FRAME_MS = VOCAL_FRAME_MS; // 20Hz 時間軸嘴型包
const DEFAULT_EXPRESSION_AUTO_RESET_MS = 18000;
const MAX_DISPLAY_CHARS = 180;
/** 單一語音房的應援上限：每則都要扇出給全房觀眾，只限制單一連線擋不住人多時的洗版。 */
const CHEERS_PER_ROOM_PER_SECOND = 20;

export interface ActivityGestureEvent {
  name: string;
  id: number;
  action: Behavior;
  motion?: string;
  startedAt: number;
  side: 1 | -1;
}

export interface ActivityLipSyncPayload {
  id: number;
  frameMs: number;
  startedAt: number;
  values: number[];
  /** values 來自純人聲強度（唱歌且有 .rms）時為 true。 */
  vocal?: boolean;
  /** 有表演譜時才有，時間原點與 values 相同。 */
  performance?: SongPerformance;
  /** 查到同步歌詞時才有，時間原點與 values 相同，依 t 遞增。 */
  lyrics?: LyricLine[];
}

export interface RoomStageSnapshot {
  guildId: string;
  channelId: string;
  state: OverlayState;
  speaker: string;
  userText: string;
  replyText: string;
  activeExpressions: string[];
  activeExpressionFiles: string[];
  activeGesture: ActivityGestureEvent | null;
  lipSync: ActivityLipSyncPayload | null;
  updatedAt: number;
}

export type ActivityStageMessage =
  | { type: "snapshot"; room: RoomStageSnapshot }
  | { type: "stage_update"; room: RoomStageSnapshot }
  | { type: "live2d_update"; room: RoomStageSnapshot }
  | { type: "lipsync_start"; guildId: string; channelId: string; lipSync: ActivityLipSyncPayload }
  | { type: "lipsync_stop"; guildId: string; channelId: string; updatedAt: number }
  /** 觀眾應援。刻意不帶送出者身分；x、y 為相對舞台寬高的比例。 */
  | { type: "cheer"; id: number; x: number; y: number; at: number };

export type ActivityRoomSubscriber = (message: ActivityStageMessage) => void;

export interface ActivityStageHubOptions {
  actions?: ActionLibrary;
  modelCatalog?: ActivityModelCatalog | null;
  lipSyncGain?: number;
  expressionAutoResetMs?: number;
  now?: () => number;
}

interface RoomRuntime {
  snapshot: RoomStageSnapshot;
  /** 訂閱者 → 其憑證綁定的語音頻道 ID；推播前一律比對 room.snapshot.channelId。 */
  subscribers: Map<ActivityRoomSubscriber, string>;
  expressionResetTimer: ReturnType<typeof setTimeout> | null;
  lipSyncId: number;
  gestureSide: 1 | -1;
  cheerWindows: Map<string, { resetAt: number; count: number }>;
}

function clipText(raw: string | undefined): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_DISPLAY_CHARS) return compact;
  return `${compact.slice(0, MAX_DISPLAY_CHARS - 1)}…`;
}

/**
 * 從 48kHz stereo 16-bit LE PCM 預先計算 20Hz（每 50ms 一點）嘴型開合時間軸，
 * 透過單一極小封包傳給該語音房前端，避免跨網段網路抖動造成對嘴卡頓。
 */
export function computeMouthEnvelopeFromPcm(
  pcm48kStereo: Buffer,
  gain: number = 7.5,
  frameMs: number = DEFAULT_LIPSYNC_FRAME_MS,
): number[] {
  if (pcm48kStereo.length < 4) return [];
  const safeFrameMs = Math.max(20, Math.min(200, Math.floor(frameMs)));
  const frameBytes = Math.max(4, Math.floor((safeFrameMs / 1000) * PCM_BYTES_PER_SECOND) & ~3);
  const values: number[] = [];
  for (let offset = 0; offset < pcm48kStereo.length; offset += frameBytes) {
    const end = Math.min(pcm48kStereo.length, offset + frameBytes) & ~3;
    if (end <= offset) break;
    const raw = computeMouthOpenFromPcm(pcm48kStereo.subarray(offset, end), gain);
    values.push(Math.round(raw * 1000) / 1000);
  }
  return values;
}

function createIdleSnapshot(guildId: string, channelId: string, updatedAt: number): RoomStageSnapshot {
  return {
    guildId,
    channelId,
    state: "idle",
    speaker: "",
    userText: "",
    replyText: "",
    activeExpressions: [],
    activeExpressionFiles: [],
    activeGesture: null,
    lipSync: null,
    updatedAt,
  };
}

function cloneLipSync(lipSync: ActivityLipSyncPayload, includeAudio = true): ActivityLipSyncPayload {
  // 整首歌的時間軸只在開始播放與補發快照時送，一般狀態更新不重送。
  const { performance, lyrics, ...rest } = lipSync;
  const copy: ActivityLipSyncPayload = { ...rest, values: includeAudio ? [...lipSync.values] : [] };
  if (performance && includeAudio) {
    copy.performance = { ...performance, pitch: [...performance.pitch],
      energy: [...performance.energy], beats: [...performance.beats] };
    if (performance.spread) copy.performance.spread = [...performance.spread];
    if (performance.open) copy.performance.open = [...performance.open];
  }
  if (lyrics && includeAudio) copy.lyrics = lyrics.map(line => ({ ...line }));
  return copy;
}

function cloneSnapshot(snap: RoomStageSnapshot, includeAudio = true): RoomStageSnapshot {
  return {
    ...snap,
    activeExpressions: [...snap.activeExpressions],
    activeExpressionFiles: [...snap.activeExpressionFiles],
    activeGesture: snap.activeGesture ? { ...snap.activeGesture } : null,
    lipSync: snap.lipSync ? cloneLipSync(snap.lipSync, includeAudio) : null,
  };
}

/**
 * 依伺服器（guildId）完全隔離的多語音房舞台狀態中樞：
 * - 不同伺服器的字幕、說話狀態、嘴型包、表情與肢體動作各自獨立，絕不串台。
 * - 機器人每個伺服器同時只在一個語音頻道，房間以 guildId 為單位；但每位訂閱者都綁定憑證內的
 *   語音頻道，推播前必須比對 room.channelId，同伺服器其他語音頻道的觀眾只會看到閒置舞台。
 * - 新連線加入時立刻補發該房目前快照；離開或切換語音頻道時自動清空舊頻道觀眾的畫面。
 */
export class ActivityStageHub {
  private readonly actions: ActionLibrary;
  private gestureSequence = 0;
  private cheerSequence = 0;
  private readonly rooms = new Map<string, RoomRuntime>();
  private readonly modelCatalog: ActivityModelCatalog | null;
  private readonly lipSyncGain: number;
  private readonly expressionAutoResetMs: number;
  private readonly now: () => number;

  constructor(options: ActivityStageHubOptions = {}) {
    this.actions = options.actions ?? buildActions();
    this.modelCatalog = options.modelCatalog ?? null;
    this.lipSyncGain = options.lipSyncGain ?? 7.5;
    this.expressionAutoResetMs = Math.max(
      0,
      options.expressionAutoResetMs ?? DEFAULT_EXPRESSION_AUTO_RESET_MS,
    );
    this.now = options.now ?? Date.now;
  }

  /** 預覽與觀眾本機互動只取得已解析的行為，不能向其他觀眾送出控制訊息。 */
  localAction(name: string) {
    const key = actionKey(name);
    const action = this.actions.actions.get(key);
    if (!action) return;
    const motion = this.modelCatalog?.profile.motions[key];
    return { name: key, action, motion: typeof motion === "string" ? motion : undefined,
      expression: this.modelCatalog?.resolveExpression(key)?.file };
  }

  expressionState(guildId: string) {
    const names = this.rooms.get(guildId)?.snapshot.activeExpressions ?? [];
    return "目前表情為" + (names.filter(name => this.actions.actions.has(name)).join("、") || "預設");
  }

  previewActions() {
    return Array.from(this.actions.actions.keys(), name => this.localAction(name));
  }

  /** 取得或建立房間；只負責建立，不改寫既有房間的 channelId 或快照。 */
  private getOrCreateRoom(guildId: string): RoomRuntime {
    let room = this.rooms.get(guildId);
    if (!room) {
      room = {
        snapshot: createIdleSnapshot(guildId, "", this.now()),
        subscribers: new Map(),
        expressionResetTimer: null,
        lipSyncId: 0,
        gestureSide: 1,
        cheerWindows: new Map(),
      };
      this.rooms.set(guildId, room);
    }
    return room;
  }

  private deliver(subscriber: ActivityRoomSubscriber, message: ActivityStageMessage): void {
    try {
      subscriber(message);
    } catch {
      // 單一訂閱者錯誤不影響同房其他觀眾
    }
  }

  /** 只推播給憑證頻道與機器人目前所在語音頻道相同的訂閱者。 */
  private broadcast(room: RoomRuntime, message: ActivityStageMessage): void {
    const activeChannelId = room.snapshot.channelId;
    if (!activeChannelId) return;
    for (const [sub, channelId] of room.subscribers) {
      if (channelId !== activeChannelId) continue;
      this.deliver(sub, message);
    }
  }

  /** 依訂閱者所屬頻道產生可見快照：不同頻道一律只看到閒置空白狀態。 */
  private viewFor(room: RoomRuntime, channelId: string): RoomStageSnapshot {
    if (room.snapshot.channelId && room.snapshot.channelId === channelId) {
      return cloneSnapshot(room.snapshot);
    }
    return createIdleSnapshot(room.snapshot.guildId, channelId, room.snapshot.updatedAt);
  }

  /**
   * 機器人所在語音頻道變更：重設舞台狀態並讓舊頻道訂閱者收到清空畫面，
   * 避免舊頻道觀眾殘留或繼續看到新頻道的字幕、嘴型與表情。
   */
  private switchRoomChannel(room: RoomRuntime, channelId: string): void {
    const previousChannelId = room.snapshot.channelId;
    if (previousChannelId === channelId) return;
    this.clearExpressionTimer(room);
    const now = this.now();
    room.snapshot = createIdleSnapshot(room.snapshot.guildId, channelId, now);
    if (!previousChannelId) return;
    for (const [sub, subChannelId] of room.subscribers) {
      if (subChannelId !== previousChannelId) continue;
      this.deliver(sub, {
        type: "stage_update",
        room: createIdleSnapshot(room.snapshot.guildId, subChannelId, now),
      });
    }
  }

  /** 房間無訂閱者且已閒置時釋放，避免無用房間累積。 */
  private releaseRoomIfUnused(guildId: string, room: RoomRuntime): void {
    if (this.rooms.get(guildId) !== room) return;
    if (room.subscribers.size > 0 || room.snapshot.channelId || room.expressionResetTimer) return;
    this.rooms.delete(guildId);
  }

  private clearExpressionTimer(room: RoomRuntime): void {
    if (room.expressionResetTimer) {
      clearTimeout(room.expressionResetTimer);
      room.expressionResetTimer = null;
    }
  }

  private scheduleExpressionReset(room: RoomRuntime): void {
    this.clearExpressionTimer(room);
    if (this.expressionAutoResetMs <= 0) return;
    room.expressionResetTimer = setTimeout(() => {
      room.expressionResetTimer = null;
      if (room.snapshot.activeExpressions.length === 0 && !room.snapshot.activeGesture) return;
      room.snapshot = {
        ...room.snapshot,
        activeExpressions: [],
        activeExpressionFiles: [],
        activeGesture: null,
        updatedAt: this.now(),
      };
      this.broadcast(room, { type: "live2d_update", room: cloneSnapshot(room.snapshot, false) });
    }, this.expressionAutoResetMs);
    room.expressionResetTimer.unref?.();
  }

  /**
   * 訂閱指定伺服器＋語音頻道的舞台更新，建立時立即送出該頻道可見的快照；回傳取消訂閱函式。
   * 訂閱不會改寫房間的 channelId 或快照（房間頻道只由機器人實際所在語音頻道決定）。
   */
  subscribe(guildId: string, subscriber: ActivityRoomSubscriber, channelId: string): () => void {
    const room = this.getOrCreateRoom(guildId);
    room.subscribers.set(subscriber, channelId);
    try {
      subscriber({ type: "snapshot", room: this.viewFor(room, channelId) });
    } catch {
      room.subscribers.delete(subscriber);
      this.releaseRoomIfUnused(guildId, room);
      return () => undefined;
    }
    return () => {
      room.subscribers.delete(subscriber);
      this.releaseRoomIfUnused(guildId, room);
    };
  }

  /** 讀取房間目前快照（唯讀，不建立房間）。 */
  getSnapshot(guildId: string): RoomStageSnapshot {
    const room = this.rooms.get(guildId);
    return room ? cloneSnapshot(room.snapshot) : createIdleSnapshot(guildId, "", this.now());
  }

  /** 機器人加入或被移動到指定語音頻道時呼叫；頻道不同時清空舊頻道觀眾畫面。 */
  setGuildChannel(guildId: string, channelId: string): void {
    if (!channelId) {
      this.clearGuild(guildId);
      return;
    }
    this.switchRoomChannel(this.getOrCreateRoom(guildId), channelId);
  }

  getSubscriberCount(guildId?: string): number {
    if (guildId) return this.rooms.get(guildId)?.subscribers.size ?? 0;
    let total = 0;
    for (const room of this.rooms.values()) total += room.subscribers.size;
    return total;
  }

  /** 更新單一伺服器的語音狀態與字幕（僅推播給該伺服器訂閱者）。 */
  updateVoiceOverlay(guildId: string, channelId: string, update: OverlayUpdate): void {
    const room = this.getOrCreateRoom(guildId);
    if (channelId) this.switchRoomChannel(room, channelId);
    const prev = room.snapshot;
    const next: RoomStageSnapshot = {
      ...prev,
      state: update.state,
      speaker: update.speaker !== undefined ? clipText(update.speaker) : prev.speaker,
      userText: update.userText !== undefined ? clipText(update.userText) : prev.userText,
      replyText: update.replyText !== undefined ? clipText(update.replyText) : prev.replyText,
      updatedAt: this.now(),
    };
    if (update.state === "idle" && update.replyText === undefined) {
      next.lipSync = null;
    }
    room.snapshot = next;
    this.broadcast(room, { type: "stage_update", room: cloneSnapshot(next, false) });
  }

  /** 依該句 48kHz PCM 產生嘴型時間軸包並推播給指定語音房。 */
  startLipSync(guildId: string, pcm48kStereo: Buffer, vocals?: Float32Array, performance?: SongPerformance,
    lyrics?: LyricLine[]): void {
    const values = vocals ? Array.from(vocals, rms => mouthFromLevel(rms, this.lipSyncGain))
      : computeMouthEnvelopeFromPcm(pcm48kStereo, this.lipSyncGain, DEFAULT_LIPSYNC_FRAME_MS);
    if (values.length === 0) return;
    const room = this.getOrCreateRoom(guildId);
    room.lipSyncId += 1;
    const payload: ActivityLipSyncPayload = {
      id: room.lipSyncId,
      frameMs: DEFAULT_LIPSYNC_FRAME_MS,
      startedAt: this.now(),
      values,
    };
    if (vocals) {
      payload.vocal = true;
      // 表演譜只跟著人聲時間軸走；沒有人聲強度時舞台無從對齊。
      if (performance) payload.performance = performance;
      if (lyrics?.length) payload.lyrics = lyrics;
    }
    room.snapshot = {
      ...room.snapshot,
      lipSync: payload,
      updatedAt: payload.startedAt,
    };
    this.broadcast(room, {
      type: "lipsync_start",
      guildId,
      channelId: room.snapshot.channelId,
      lipSync: cloneLipSync(payload),
    });
  }

  /** 播音結束或插話中止時立刻歸零指定語音房的嘴型。 */
  stopLipSync(guildId: string): void {
    const room = this.rooms.get(guildId);
    if (!room) return;
    const now = this.now();
    room.snapshot = {
      ...room.snapshot,
      lipSync: null,
      updatedAt: now,
    };
    this.broadcast(room, { type: "lipsync_stop", guildId, channelId: room.snapshot.channelId, updatedAt: now });
  }

  /**
   * 轉發觀眾應援給同一語音頻道的訂閱者。比對送出者的頻道而非機器人所在頻道：
   * 本機預覽的房間沒有機器人，仍要收得到自己的應援。超過上限直接丟棄。
   */
  cheer(guildId: string, channelId: string, x: number, y: number): void {
    const room = this.rooms.get(guildId);
    if (!room || !channelId) return;
    const listeners = [...room.subscribers].filter(([, subscribed]) => subscribed === channelId);
    if (!listeners.length) return;
    const at = this.now();
    let window = room.cheerWindows.get(channelId);
    if (!window || at >= window.resetAt) {
      window = { resetAt: at + 1000, count: 0 };
      room.cheerWindows.set(channelId, window);
    }
    if (window.count >= CHEERS_PER_ROOM_PER_SECOND) return;
    window.count++;
    const message: ActivityStageMessage = { type: "cheer", id: ++this.cheerSequence, x, y, at };
    for (const [subscriber] of listeners) this.deliver(subscriber, message);
  }

  /** 套用模型回覆中解析出的 `[live2d:...]` 表情與內建肢體動作到指定語音房。 */
  applyDirectives(guildId: string, directives: readonly string[]): void {
    if (directives.length === 0) return;
    const room = this.getOrCreateRoom(guildId);
    const exprNames: string[] = [];
    const exprFiles: string[] = [];
    const seenFiles = new Set<string>();
    let gesture: ActivityGestureEvent | null = null;
    let shouldReset = false;

    for (const raw of directives) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed === "重設" || trimmed === "重置" || trimmed.toLowerCase() === "reset") {
        shouldReset = true;
        continue;
      }
      const key = actionKey(trimmed);
      const builtin = resolveBuiltinGesture(trimmed);
      const action = this.actions.actions.get(key);
      if (action && gesture) gesture.action = overlayBehavior(gesture.action, action);
      if (action && !gesture) {
        room.gestureSide = room.gestureSide === 1 ? -1 : 1;
        const motion = this.modelCatalog?.profile.motions[key];
        gesture = { id: ++this.gestureSequence, name: builtin ?? key, action, startedAt: this.now(),
          side: room.gestureSide, motion: typeof motion === "string" ? motion : undefined };
      }
      if (builtin && !this.modelCatalog) continue;
      const matchedExp = this.modelCatalog?.resolveExpression(action ? key : trimmed);
      if (matchedExp && !seenFiles.has(matchedExp.file)) {
        seenFiles.add(matchedExp.file);
        exprNames.push(action ? key : matchedExp.name);
        exprFiles.push(matchedExp.file);
      } else if (!this.modelCatalog && !exprNames.includes(trimmed)) {
        // 未載入 Live2D 模型檔時，仍在階段 1 顯示情緒名稱供字幕／立繪反應使用
        exprNames.push(trimmed);
      }
    }

    if (shouldReset) {
      this.clearExpressionTimer(room);
      room.snapshot = {
        ...room.snapshot,
        activeExpressions: [],
        activeExpressionFiles: [],
        activeGesture: null,
        updatedAt: this.now(),
      };
      this.broadcast(room, { type: "live2d_update", room: cloneSnapshot(room.snapshot, false) });
      return;
    }

    if (exprNames.length === 0 && !gesture) return;

    room.snapshot = {
      ...room.snapshot,
      activeExpressions: exprNames.length > 0 ? exprNames : room.snapshot.activeExpressions,
      activeExpressionFiles: exprFiles.length > 0 ? exprFiles : room.snapshot.activeExpressionFiles,
      activeGesture: gesture ?? room.snapshot.activeGesture,
      updatedAt: this.now(),
    };
    this.scheduleExpressionReset(room);
    this.broadcast(room, { type: "live2d_update", room: cloneSnapshot(room.snapshot, false) });
  }

  /** Bot 離開某伺服器語音房時重置該房狀態，並通知原頻道觀眾清空畫面（不影響其他伺服器）。 */
  clearGuild(guildId: string): void {
    const room = this.rooms.get(guildId);
    if (!room) return;
    if (room.snapshot.channelId) {
      this.switchRoomChannel(room, "");
    } else {
      this.clearExpressionTimer(room);
      room.snapshot = createIdleSnapshot(guildId, "", this.now());
    }
    this.releaseRoomIfUnused(guildId, room);
  }

  dispose(): void {
    for (const room of this.rooms.values()) {
      this.clearExpressionTimer(room);
      room.subscribers.clear();
    }
    this.rooms.clear();
  }
}
