import assert from "node:assert/strict";
import test from "node:test";
import { MessageFlags } from "discord.js";
import type { Replier } from "../src/core/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { openDatabase } from "../src/memory/db.js";
import {
  handleSlashCommand,
  shouldRespond,
  type SlashCommandInteraction,
} from "../src/discord/discord.js";
import {
  GuildPersonaError,
  GuildPersonaStore,
  MAX_GUILD_PERSONA_CHARS,
} from "../src/discord/guild-persona.js";
import {
  ChannelDiaryStore,
  ChannelDiaryWriter,
  LivenessTracker,
  RecentGuildTextBridge,
  computeBurstDelayMs,
  formatElapsedGap,
  getTaipeiSchedule,
  inferMoodFromLive2dDirectives,
  isValidReactionEmoji,
  matchesNameTrigger,
  parseAndStripLivenessTags,
  splitBurstMessages,
  voiceMentionsImage,
} from "../src/discord/liveness.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

test("getTaipeiSchedule 與 formatElapsedGap 正確對應台灣時段與時間間隔", () => {
  const lateNight = getTaipeiSchedule(new Date("2026-12-06T18:15:00Z")); // 台北 02:15
  assert.equal(lateNight.dateKey, "2026-12-07");
  assert.equal(lateNight.period, "深夜");
  assert.match(lateNight.displayTime, /2026\/12\/07.*深夜 02:15/);
  assert.ok(lateNight.activity.length > 0);

  const afternoon = getTaipeiSchedule(new Date("2026-12-07T07:30:00Z")); // 台北 15:30（週一）
  assert.equal(afternoon.period, "下午");

  const now = 1_700_000_000_000;
  assert.equal(formatElapsedGap(undefined, now), "今天剛開始聊");
  assert.equal(formatElapsedGap(now - 30_000, now), "剛才還在聊");
  assert.match(formatElapsedGap(now - 10 * 60_000, now), /10 分鐘前/);
  assert.match(formatElapsedGap(now - 4 * 3600_000, now), /4 小時/);
  assert.match(formatElapsedGap(now - 3 * 86400_000, now), /3 天/);
});

test("getTaipeiSchedule 只在週一至週五下午出現下班倒數，週末改用週末版下午狀態", () => {
  // 2026-12-11（五）台北 14:00～17:30
  const weekdayAfternoon = Array.from({ length: 8 }, (_, i) =>
    getTaipeiSchedule(new Date(Date.parse("2026-12-11T06:00:00Z") + i * 30 * 60_000)),
  );
  assert.ok(weekdayAfternoon.every((s) => s.period === "下午"));
  assert.ok(
    weekdayAfternoon.some((s) => s.activity === "晃著尾巴幫大家數下班倒數"),
    "週五下午應會輪到下班倒數",
  );
  assert.ok(
    weekdayAfternoon.every((s) => s.activity !== "晃著尾巴陪大家耍廢過週末"),
    "平日下午不應出現週末版文案",
  );

  // 2026-12-12（六）與 2026-12-13（日）全天 00:00～23:30
  for (const utcStart of ["2026-12-11T16:00:00Z", "2026-12-12T16:00:00Z"]) {
    const fullDay = Array.from({ length: 48 }, (_, i) =>
      getTaipeiSchedule(new Date(Date.parse(utcStart) + i * 30 * 60_000)),
    );
    assert.ok(
      fullDay.every((s) => !/上班|下班/.test(s.activity)),
      "週末全天都不應出現上下班相關狀態",
    );
    const afternoon = fullDay.filter((s) => s.period === "下午");
    assert.ok(
      afternoon.some((s) => s.activity === "晃著尾巴陪大家耍廢過週末"),
      "週末下午應使用週末版狀態替換",
    );
  }
});

test("只有補話時直接當正文，保留反應與心情且不重複補送", () => {
  const reply = "留言說「我進來是為了要出去」也太貼切，繞來繞去像在打轉";
  const parsed = parseAndStripLivenessTags(`[followup:${reply}]`);
  assert.equal(parsed.text, reply);
  assert.equal(parsed.followup, undefined);
  assert.deepEqual(parseAndStripLivenessTags(" [react:😂][mood:開心]\n[followup：真的耶] "), {
    text: "真的耶", followup: undefined, reactionEmoji: "😂", mood: "開心",
  });
});

test("parseAndStripLivenessTags 嚴格驗證單一 emoji 並完整剝除所有內聯標籤", () => {
  assert.equal(isValidReactionEmoji("😂"), true);
  assert.equal(isValidReactionEmoji("❤️"), true);
  assert.equal(isValidReactionEmoji("not-emoji"), false);
  assert.equal(isValidReactionEmoji("😂😂"), false);

  const parsed = parseAndStripLivenessTags(
    "[react:😂][mood:得意] 早就跟你說過會這樣吧！[followup：對了早點去睡啦]",
  );
  assert.equal(parsed.text, "早就跟你說過會這樣吧！");
  assert.equal(parsed.reactionEmoji, "😂");
  assert.equal(parsed.mood, "得意");
  assert.equal(parsed.followup, "對了早點去睡啦");

  // 非法 react 字串不會被接受，但標籤仍會被安全剝除不外露
  const bad = parseAndStripLivenessTags("[react:hack] 正常內容");
  assert.equal(bad.text, "正常內容");
  assert.equal(bad.reactionEmoji, undefined);

  assert.equal(inferMoodFromLive2dDirectives(["臉紅", "害羞"]), "有點害羞");
  assert.equal(inferMoodFromLive2dDirectives(["黑脸"]), "有點氣噗噗");
});

test("splitBurstMessages 拆出 2～3 則短訊，且保護程式碼區塊、條列與長文不硬拆", () => {
  const shortBurst = splitBurstMessages("蛤？你認真要半夜寫程式喔？快去洗洗睡啦！");
  assert.equal(shortBurst.length, 2);
  assert.equal(shortBurst.join(""), "蛤？你認真要半夜寫程式喔？快去洗洗睡啦！");
  assert.ok(computeBurstDelayMs(shortBurst[1]!) >= 650 && computeBurstDelayMs(shortBurst[1]!) <= 1400);

  const multiPara = splitBurstMessages("第一句吐槽。\n第二句補刀。\n第三句順便關心一下。");
  assert.deepEqual(multiPara, ["第一句吐槽。", "第二句補刀。", "第三句順便關心一下。"]);

  const withCode = "這樣寫就好：\n```ts\nconst x = 1;\n```\n懂了沒？";
  assert.deepEqual(splitBurstMessages(withCode), [withCode]);

  const withBullets = "三件事：\n- 第一點\n- 第二點\n- 第三點";
  assert.deepEqual(splitBurstMessages(withBullets), [withBullets]);

  const longExplain = "這是一段非常詳細的解釋內容。".repeat(25);
  assert.deepEqual(splitBurstMessages(longExplain), [longExplain]);
});

test("matchesNameTrigger 與 shouldRespond 支援有權限頻道內繁簡名字插嘴且遵守邊界", async () => {
  assert.equal(matchesNameTrigger("大肥魚你在幹嘛", ["大肥魚", "肥魚"]), true);
  assert.equal(matchesNameTrigger("大肥鱼快出來", ["大肥魚", "肥魚"]), true);
  assert.equal(matchesNameTrigger("今天晚餐吃拉麵", ["大肥魚", "肥魚"]), false);
  assert.equal(matchesNameTrigger("大肥魚" + "長".repeat(320), ["大肥魚"]), false);

  assert.equal(
    await shouldRespond({
      authorIsBot: false,
      isWebhook: false,
      isSystem: false,
      guildId: "g1",
      channelId: "ch-ok",
      canReply: true,
      mentionsBot: false,
      isReplyToBot: async () => false,
      matchesNameCall: () => true,
    }),
    true,
  );
  // 無回覆權限頻道即使喊名字也絕不觸發
  assert.equal(
    await shouldRespond({
      authorIsBot: false,
      isWebhook: false,
      isSystem: false,
      guildId: "g1",
      channelId: "ch-other",
      canReply: false,
      mentionsBot: false,
      isReplyToBot: async () => false,
      matchesNameCall: () => true,
    }),
    false,
  );
});

test("LivenessTracker 維護心情自然淡出、補話冷卻、名字插嘴冷卻與動態提示段落", () => {
  let fakeNow = new Date("2026-12-07T13:00:00Z").getTime(); // 台北 21:00
  const tracker = new LivenessTracker({
    moodDecayMs: 1000,
    followupCooldownMs: 5000,
    nameTriggerCooldownMs: 2000,
    now: () => fakeNow,
  });

  assert.equal(tracker.getMood("c1"), "平靜");
  tracker.setMood("c1", "有點氣噗噗");
  assert.equal(tracker.getMood("c1"), "有點氣噗噗");
  const prompt = tracker.buildPromptSection("c1", { allowReact: true, allowFollowup: true });
  assert.match(prompt, /目前心情：有點氣噗噗/);
  assert.match(prompt, /大多數普通對話不要加/);
  assert.match(prompt, /偶發補話/);

  fakeNow += 1500;
  assert.equal(tracker.getMood("c1"), "平靜", "超過衰減時間應自然恢復平靜");

  assert.equal(tracker.consumeFollowupSlot("c1"), true);
  assert.equal(tracker.consumeFollowupSlot("c1"), false, "冷卻內應禁止重複補話");
  fakeNow += 5001;
  assert.equal(tracker.consumeFollowupSlot("c1"), true);

  assert.equal(tracker.allowNameTrigger("c1"), true);
  assert.equal(tracker.allowNameTrigger("c1"), false, "冷卻內應限制未 @ 名字插嘴");
  fakeNow += 2001;
  assert.equal(tracker.allowNameTrigger("c1"), true);
});

test("ChannelDiaryStore 與 ChannelDiaryWriter 共用單一 SQLite 並於閒置時更新每日小日記", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new ChannelDiaryStore(db);
    let updatedSummary = "";
    const writer = new ChannelDiaryWriter(
      {
        async complete() {
          return "今天 NICK 一直在調我的 Live2D 動作，雖然嘴上抱怨很忙但其實超開心的。";
        },
      },
      store,
      {
        runWhenIdle: async (task) => await task(),
        minMessages: 4,
        updateIntervalMs: 60_000,
        onUpdated: (_ch, _date, summary) => {
          updatedSummary = summary;
        },
      },
    );

    writer.recordTurn("c1", "NICK", "調一下動作", "好啦隨便你");
    assert.equal(store.listRecent("c1").length, 0, "未達門檻前不應寫日記");
    writer.recordTurn("c1", "NICK", "看起來不錯喔", "那當然，本魚天生麗質");
    await new Promise((r) => setTimeout(r, 20));

    const recent = store.listRecent("c1", 2);
    assert.equal(recent.length, 1);
    assert.match(recent[0]!.summary, /Live2D/);
    assert.equal(updatedSummary, recent[0]!.summary);
  } finally {
    db.close();
  }
});

test("loadAppConfig 驗證活人感相關環境變數設定", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.liveness.burstReply, true);
  assert.equal(def.liveness.reactionsEnabled, true);
  assert.equal(def.liveness.presenceEnabled, true);
  assert.equal(def.liveness.moodEnabled, true);
  assert.equal(def.liveness.diaryEnabled, true);
  assert.equal(def.liveness.followupEnabled, true);
  assert.equal(def.liveness.followupCooldownMs, 300000);
  assert.deepEqual(def.liveness.nameTriggerWords, ["大肥魚", "肥魚"]);
  assert.equal(def.liveness.nameTriggerCooldownMs, 45000);

  const custom = loadAppConfig({
    ...BASE_ENV,
    DISCORD_BURST_REPLY: "false",
    DISCORD_REACTIONS_ENABLED: "false",
    NAME_TRIGGER_WORDS: "",
    FOLLOWUP_COOLDOWN_MS: "60000",
  });
  assert.equal(custom.liveness.burstReply, false);
  assert.equal(custom.liveness.reactionsEnabled, false);
  assert.deepEqual(custom.liveness.nameTriggerWords, []);
  assert.equal(custom.liveness.followupCooldownMs, 60000);

  assert.throws(() => loadAppConfig({ ...BASE_ENV, FOLLOWUP_COOLDOWN_MS: "100" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, NAME_TRIGGER_COOLDOWN_MS: "-1" }), ConfigError);
});

test("GuildPersonaStore 以單一 SQLite 隔離各伺服器專屬人設補充並驗證長度與格式", () => {
  const db = openDatabase(":memory:");
  try {
    const store = new GuildPersonaStore(db, () => 1_700_000_000_000);
    assert.equal(store.get("g1"), null);
    assert.equal(store.getPromptSection("g1"), undefined);

    const saved = store.set("g1", "這裡是老朋友遊戲群，大家常打瓦羅蘭，講話可以更隨興一點。", "NICK");
    assert.equal(saved.guildId, "g1");
    assert.equal(saved.updatedBy, "NICK");
    assert.equal(store.get("g2"), null, "不同伺服器的人設應互相隔離");

    const section = store.getPromptSection("g1");
    assert.ok(section);
    assert.match(section, /本伺服器專屬風格補充/);
    assert.match(section, /大肥魚核心身分/);
    assert.match(section, /瓦羅蘭/);

    assert.throws(() => store.set("g1", "   "), GuildPersonaError);
    assert.throws(() => store.set("g1", "含控制字元\x07"), GuildPersonaError);
    assert.throws(() => store.set("g1", "字".repeat(MAX_GUILD_PERSONA_CHARS + 1)), GuildPersonaError);

    assert.equal(store.clear("g1"), true);
    assert.equal(store.clear("g1"), false);
    assert.equal(store.get("g1"), null);
  } finally {
    db.close();
  }
});

test("handleSlashCommand 處理 /persona 查看、權限隔離、設定與重設（強制 Ephemeral）", async () => {
  const db = openDatabase(":memory:");
  const store = new GuildPersonaStore(db);
  const allowed = { mode: "whitelist" as const, channels: new Set(["111111111111111111"]) };
  const dummyReplier: Replier = {
    async reply() {
      return "ok";
    },
    resetChannel() {
      // noop
    },
  };
  const replies: Array<{ content: string; ephemeral: boolean }> = [];

  const makeInteraction = (
    opts: Record<string, string | null>,
    canManageGuild: boolean,
  ): SlashCommandInteraction => ({
    commandName: "persona",
    guildId: "g1",
    channelId: "111111111111111111",
    userId: "u1",
    speaker: "NICK",
    canManageGuild,
    getStringOption: (name) => opts[name] ?? null,
    reply: async (payload) => {
      replies.push({ content: payload.content, ephemeral: payload.flags === MessageFlags.Ephemeral });
    },
  });

  try {
    // 1. 尚未設定時一般成員可私密查看
    await handleSlashCommand(makeInteraction({}, false), allowed, dummyReplier, {
      guildPersonaStore: store,
    });
    assert.match(replies.at(-1)!.content, /預設大肥魚人設/);

    // 2. 無管理權限不可修改或重設
    await handleSlashCommand(
      makeInteraction({ 操作: "set", 內容: "偷偷改人設" }, false),
      allowed,
      dummyReplier,
      { guildPersonaStore: store },
    );
    assert.match(replies.at(-1)!.content, /管理伺服器/);
    assert.equal(store.get("g1"), null);

    // 3. 管理員可直接填內容快速設定，查看會回傳已存內容，並可重設
    await handleSlashCommand(
      makeInteraction({ 內容: "這群常聊寫程式與硬體，多用工程師梗吐槽。" }, true),
      allowed,
      dummyReplier,
      { guildPersonaStore: store },
    );
    assert.match(replies.at(-1)!.content, /已更新/);
    assert.match(store.get("g1")?.prompt ?? "", /工程師梗/);

    await handleSlashCommand(makeInteraction({ 操作: "view" }, false), allowed, dummyReplier, {
      guildPersonaStore: store,
    });
    assert.match(replies.at(-1)!.content, /工程師梗/);

    await handleSlashCommand(makeInteraction({ 操作: "reset" }, true), allowed, dummyReplier, {
      guildPersonaStore: store,
    });
    assert.match(replies.at(-1)!.content, /恢復純預設/);
    assert.equal(store.get("g1"), null);
    assert.ok(replies.every((r) => r.ephemeral));
  } finally {
    db.close();
  }
});

test("RecentGuildTextBridge 銜接同伺服器文字脈絡與 3 分鐘內暫存圖片，且僅在語音問圖時附圖", () => {
  let fakeNow = 1_700_000_000_000;
  const bridge = new RecentGuildTextBridge({
    textTtlMs: 10 * 60_000,
    imageTtlMs: 3 * 60_000,
    now: () => fakeNow,
  });
  const fakeImg = {
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 128,
    dataUrl: "data:image/png;base64,AA==",
  };

  assert.equal(voiceMentionsImage("幫我看一下剛貼的那張圖寫什麼"), true);
  assert.equal(voiceMentionsImage("晚餐吃拉麵好不好"), false);

  bridge.recordTextTurn("g1", "阿明", "我等下要打副本", "加油別躺地板", [fakeImg]);

  // 一般語音閒聊：帶文字脈絡，但不白白附圖消耗 token
  const chatCtx = bridge.getContextForVoice("g1", "你剛剛說別躺地板是什麼意思");
  assert.match(chatCtx.systemNote ?? "", /我等下要打副本/);
  assert.equal(chatCtx.images, undefined);
  assert.deepEqual(chatCtx.speakers, ["阿明"]);

  // 語音問圖：在 3 分鐘內直接附上暫存圖
  const imgCtx = bridge.getContextForVoice("g1", "幫我看這張圖裡面的字");
  assert.equal(imgCtx.images?.length, 1);
  assert.match(imgCtx.systemNote ?? "", /剛在文字頻道貼了 1 張圖片/);

  // 超過 3 分鐘後圖片過期不再附上，但 10 分鐘內文字脈絡仍在
  fakeNow += 4 * 60_000;
  const afterImgExpire = bridge.getContextForVoice("g1", "看這張圖");
  assert.equal(afterImgExpire.images, undefined);
  assert.match(afterImgExpire.systemNote ?? "", /我等下要打副本/);

  // /reset 清除
  bridge.clearGuild("g1");
  assert.deepEqual(bridge.getContextForVoice("g1", "看這張圖"), {});
});

test("LivenessTracker：固定規則段落在不同時間、心情與頻道下逐位元相同，變動內容只出現在狀態段落", () => {
  let fakeNow = new Date("2026-12-07T13:00:00Z").getTime(); // 台北 21:00
  const tracker = new LivenessTracker({ now: () => fakeNow });
  const opts = { allowReact: true, allowFollowup: true, allowMood: true };
  const diaries = [
    { channelId: "c1", diaryDate: "2026-12-06", summary: "大家在吵火鍋", msgCount: 3, updatedAt: fakeNow },
  ];

  const staticBefore = tracker.buildStaticPromptSection(opts);
  const stateBefore = tracker.buildTurnStateSections("c1", { recentDiaries: diaries });
  const legacyBefore = tracker.buildPromptSection("c1", { ...opts, recentDiaries: diaries });

  tracker.setMood("c1", "氣噗噗");
  tracker.recordInteraction("c1");
  fakeNow += 7 * 3600_000 + 123_000; // 換到台北凌晨、不同作息
  const staticAfter = tracker.buildStaticPromptSection(opts);
  const stateAfter = tracker.buildTurnStateSections("c1", { recentDiaries: diaries });

  assert.ok(staticBefore);
  assert.equal(staticAfter, staticBefore);
  assert.equal(tracker.buildStaticPromptSection(opts), tracker.buildStaticPromptSection({ ...opts }));
  assert.match(staticBefore, /^## 互動節奏與標籤規則\n- 表情反應/);
  assert.match(staticBefore, /\[mood:心情詞\]/);
  assert.match(staticBefore, /偶發補話/);
  assert.match(staticBefore, /絕不要在正文提及或解釋標籤。$/);
  assert.ok(!/現在台灣時間|目前心情|深海日記/.test(staticBefore), "固定規則不含任何每輪變動的內容");

  // 狀態段落隨時間、心情與互動間隔改變
  assert.match(stateBefore.status, /^## 目前狀態\n- 現在台灣時間：.*｜你正在：.*｜目前心情：平靜｜本頻道互動：/);
  assert.notEqual(stateAfter.status, stateBefore.status);
  assert.equal(stateBefore.diary, "- 近期深海日記（僅當背景回憶，不必硬提）：[2026-12-06] 大家在吵火鍋");
  assert.equal(tracker.buildTurnStateSections("c2").diary, undefined);
  assert.equal("diary" in tracker.buildTurnStateSections("c2", { recentDiaries: [] }), false);

  // 開關不同時規則不同；全部關閉時沒有固定段落
  assert.notEqual(tracker.buildStaticPromptSection({ ...opts, allowReact: false }), staticBefore);
  assert.equal(
    tracker.buildStaticPromptSection({ allowReact: false, allowFollowup: false, allowMood: false }),
    undefined,
  );

  // 內容只是換位置：舊版單一段落＝標題＋狀態行＋日記行＋規則各行
  const statusLine = stateBefore.status.split("\n")[1]!;
  const ruleLines = staticBefore.split("\n").slice(1);
  assert.equal(
    legacyBefore,
    ["## 目前狀態與互動節奏", statusLine, stateBefore.diary, ...ruleLines].join("\n"),
  );
});

test("同頻道各自延續心情，消氣、多人與逾時不沿用火氣", () => {
  let time = 0;
  const tracker = new LivenessTracker({ now: () => time });
  tracker.setMood("c1", "火大", "a");
  tracker.setMood("c1", "開心", "b");
  tracker.setMood("c1", "不爽", null);
  assert.equal(tracker.getMood("c1", null), "平靜");
  assert.equal(tracker.getMood("c2", "a"), "平靜");
  assert.equal(tracker.getMood("c1", "b"), "開心");
  const status = tracker.buildTurnStateSections("c1", { moodOwner: "a" }).status;
  assert.match(status, /目前心情：火大/);
  assert.match(status, /道歉就收氣/);
  assert.doesNotMatch(tracker.buildPromptSection("c1", {
    allowFollowup: false, allowReact: true, moodOwner: "b",
  }), /目前心情：火大/);
  tracker.setMood("c1", "平靜", "a");
  assert.equal(tracker.getMood("c1", "a"), "平靜");
  tracker.setMood("c1", "不爽", "a");
  time += 5 * 60_000;
  assert.equal(tracker.getMood("c1", "a"), "平靜");
  assert.equal(tracker.getMood("c1", "b"), "開心");
});

test("心情標記偶爾多空格或多一個 s，仍只顯示正文", () => {
  const parsed = parseAndStripLivenessTags("[ moods：火大 ] [ moods ] [ mool ]\n有完沒完啊？");
  assert.equal(parsed.mood, "火大");
  assert.equal(parsed.text, "有完沒完啊？");
  const aside = parseAndStripLivenessTags("[ooc][mood:火大]角色外說明[/ooc]\n好啦，知道了。");
  assert.equal(aside.text, "好啦，知道了。");
  assert.equal(aside.mood, undefined);
  assert.equal(parseAndStripLivenessTags("[mood:火大]別鬧了！[followup:等等別走]").followup, undefined);
});
