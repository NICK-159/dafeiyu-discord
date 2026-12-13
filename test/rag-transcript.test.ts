import assert from "node:assert/strict";
import test from "node:test";
import { ChatEngine, groupHistory, type HistoryEntry, TRANSCRIPT_IDLE_TTL_MS } from "../src/core/chat.js";
import type { ChatCompleter, ChatMessage, LlmMessage } from "../src/core/llm.js";
import { estimateMessageTokens } from "../src/core/text.js";
import { buildTextReplyContext } from "../src/discord/reply-context.js";
import {
  createRagPlanner,
  parseRagPlan,
  planRagLookup,
  ragPlannerTokenLimit,
  type RagPlanMeta,
  type RagPlanner,
  type RagPlannerLayoutInfo,
  type RagPlannerOptions,
} from "../src/memory/rag.js";

// RAG 查詢判斷的「逐輪追加」：端點只在上一輪送出的整份 messages 仍是新 prompt 的開頭時重用快取，
// 所以延續輪必須是上一輪實際送出內容的逐字延伸，緊接著上一輪模型的原始輸出；
// 其餘情況一律退回與 planRagLookup 完全相同的單次請求。假模型在呼叫當下複製 messages。

const CH = "text-1";
const EMPTY = '{"queries":[],"members":[]}';
const FENCED = '```json\n{"queries":["火鍋"],"members":["小美"]}\n```';
const T0 = Date.UTC(2026, 10, 1, 4, 0, 0);

type Handler = (messages: readonly LlmMessage[], n: number) => string | Promise<string>;

function recorder(handler: Handler = () => EMPTY): { calls: LlmMessage[][]; completer: ChatCompleter } {
  const calls: LlmMessage[][] = [];
  return {
    calls,
    completer: {
      async complete(messages) {
        calls.push(structuredClone(messages) as LlmMessage[]);
        return handler(messages, calls.length);
      },
    },
  };
}

interface Harness {
  planner: RagPlanner;
  calls: LlmMessage[][];
  layouts: RagPlannerLayoutInfo[];
  epoch: { value: number };
  clock: { value: number };
}

function setup(handler?: Handler, overrides: Partial<RagPlannerOptions> = {}): Harness {
  const { calls, completer } = recorder(handler);
  const layouts: RagPlannerLayoutInfo[] = [];
  const epoch = { value: 0 };
  const clock = { value: T0 };
  const planner = createRagPlanner({
    completer,
    enabled: true,
    getEpoch: () => epoch.value,
    now: () => clock.value,
    onLayout: (info) => void layouts.push(info),
    ...overrides,
  });
  return { planner, calls, layouts, epoch, clock };
}

test("Discord 連發跨越近期視窗時保留所有 ID，後續只追加未見的合併訊息", async () => {
  const h = setup();
  const entries: HistoryEntry[] = [
    { id: "1", role: "user", content: "小美：視窗外" },
    { id: "2", role: "user", content: "小美：甲", continuation: { after: "1", bodyStart: 3 } },
    { id: "3", role: "user", content: "小美：乙", continuation: { after: "2", bodyStart: 3 } },
  ];
  const plan = (id: string) => h.planner.plan("小明", "問" + id, groupHistory(entries.slice(1)),
    { channelId: CH, entries, triggerId: id });
  await plan("4");
  entries.push({ id: "4", role: "user", content: "小明：問4" },
    { id: "5", role: "assistant", content: "答一" },
    { id: "6", role: "assistant", content: "答二", continuation: { after: "5", bodyStart: 0 } });
  await plan("7");
  assert.deepEqual(h.calls[1]!.slice(0, h.calls[0]!.length), h.calls[0]);
  assert.match(String(h.calls[1]!.at(-1)?.content), /大肥魚：答一\n答二/);
  assert.doesNotMatch(String(h.calls[1]!.at(-1)?.content), /甲|乙|問4/);
  entries.push({ id: "7", role: "user", content: "小明：問7" },
    { id: "8", role: "user", content: "小明：補充", continuation: { after: "7", bodyStart: 3 } });
  await plan("9");
  assert.deepEqual(h.layouts.map(l => l.mode), ["rebuild", "continue", "continue"]);
  assert.match(String(h.calls[2]!.at(-1)?.content), /小明：補充/);
  assert.doesNotMatch(String(h.calls[2]!.at(-1)?.content), /問7|答一/);
});

type Entry = { id: string; role: "user" | "assistant"; content: string };

/** 模擬一個文字頻道：訊息 ID 遞增；每次提問前的頻道訊息（不含觸發訊息）就是 entries，近期對話為其全部。 */
class FakeChannel {
  log: Entry[] = [];
  private next = 1000;
  constructor(readonly id = CH) {}

  add(role: Entry["role"], content: string): Entry {
    const entry: Entry = { id: String(this.next++), role, content };
    this.log.push(entry);
    return entry;
  }

  history(): ChatMessage[] {
    return this.log.map(({ role, content }) => ({ role, content }));
  }

  /** 送出一則觸發訊息並回傳規劃呼叫所需的參數（觸發訊息在快照之後才進頻道）。 */
  trigger(speaker: string, text: string, epoch?: number): {
    speaker: string;
    text: string;
    history: ChatMessage[];
    meta: RagPlanMeta;
  } {
    const entries = this.log.map((entry) => ({ ...entry }));
    const history = this.history();
    const trigger = this.add("user", speaker + "：" + text);
    return {
      speaker,
      text,
      history,
      meta: { channelId: this.id, entries, triggerId: trigger.id, ...(epoch !== undefined ? { epoch } : {}) },
    };
  }

  /** 一整輪：提問 → 規劃 → bot 回覆（可多段）進頻道。 */
  async ask(h: Harness, speaker: string, text: string, replies: readonly string[] = ["好喔"]): Promise<ReturnType<typeof parseRagPlan>> {
    const t = this.trigger(speaker, text, h.epoch.value);
    const plan = await h.planner.plan(t.speaker, t.text, t.history, t.meta);
    for (const reply of replies) this.add("assistant", reply);
    return plan;
  }
}

/** planRagLookup 對同樣輸入實際送出的 messages。 */
async function single(speaker: string, text: string, history: readonly ChatMessage[]): Promise<LlmMessage[]> {
  const { calls, completer } = recorder();
  await planRagLookup(completer, speaker, text, history);
  assert.equal(calls.length, 1);
  return calls[0]!;
}

function assertExtends(next: LlmMessage[], prev: LlmMessage[], prevRaw: string, userContent: string): void {
  assert.deepStrictEqual(next.slice(0, prev.length), prev, "必須以上一輪送出的整份 messages 為開頭");
  assert.deepStrictEqual(next.slice(prev.length), [
    { role: "assistant", content: prevRaw },
    { role: "user", content: userContent },
  ]);
}

const textOf = (message: LlmMessage | undefined): string =>
  typeof message?.content === "string" ? message.content : "";

test("RAG 判斷逐字稿：連續三輪都是上一輪 messages 的逐字延伸，接上模型原始輸出（含 json 圍欄）與新 user", async () => {
  const outputs = [EMPTY, FENCED, EMPTY, EMPTY];
  const h = setup((_m, n) => outputs[n - 1]!);
  const ch = new FakeChannel();
  ch.add("user", "小美：今天好冷");
  ch.add("assistant", "多穿一點");

  const history1 = ch.history();
  assert.deepStrictEqual(await ch.ask(h, "小明", "晚餐吃什麼", ["吃火鍋"]), { queries: [], members: [] });
  assert.deepStrictEqual(h.calls[0], await single("小明", "晚餐吃什麼", history1), "第一輪與單次請求相同");

  ch.add("user", "小美：" + "長".repeat(200));
  assert.deepStrictEqual(await ch.ask(h, "小美", "還記得上次的火鍋嗎"), { queries: ["火鍋"], members: ["小美"] });
  assertExtends(
    h.calls[1]!,
    h.calls[0]!,
    EMPTY,
    "新增對話：\n大肥魚：吃火鍋\n對話：小美：" + "長".repeat(117) + "\n提問者：小美\n最新提問：還記得上次的火鍋嗎",
  );

  await ch.ask(h, "小明", "問".repeat(400));
  assertExtends(h.calls[2]!, h.calls[1]!, FENCED, "新增對話：\n大肥魚：好喔\n提問者：小明\n最新提問：" + "問".repeat(300));

  // 沒有新對話行時省略「新增對話」段。
  const t = ch.trigger("小明", "再問一次", h.epoch.value);
  ch.log.splice(-2, 1); // 上一輪的 bot 回覆沒送出去（例如被刪掉）
  await h.planner.plan(t.speaker, t.text, t.history.slice(0, -1), { ...t.meta, entries: t.meta.entries!.slice(0, -1) });
  assertExtends(h.calls[3]!, h.calls[2]!, EMPTY, "提問者：小明\n最新提問：再問一次");

  assert.deepStrictEqual(
    h.layouts.map((l) => [l.mode, l.reason, l.turns]),
    [
      ["rebuild", "尚無逐字稿", 1],
      ["continue", undefined, 2],
      ["continue", undefined, 3],
      ["continue", undefined, 4],
    ],
  );
  assert.ok(h.layouts.every((l) => l.channelId === CH));
});

test("RAG 判斷逐字稿：各種重建原因，重建輪送出的 messages 與 planRagLookup 相同", async (t) => {
  /** 先跑一輪建立逐字稿，再執行 mutate，最後一輪必須以指定原因重建。 */
  const expectRebuild = async (
    name: string,
    reason: string,
    opts: {
      overrides?: Partial<RagPlannerOptions> | ((first: LlmMessage[]) => Partial<RagPlannerOptions>);
      mutate?: (h: Harness, ch: FakeChannel) => void | Promise<void>;
      last?: (h: Harness, ch: FakeChannel) => Promise<{ speaker: string; text: string; history: ChatMessage[] }>;
    },
  ): Promise<void> => {
    await t.test(name, async () => {
      const seedChannel = (): FakeChannel => {
        const ch = new FakeChannel();
        for (const line of ["甲：一", "乙：二", "丙：三", "丁：四", "戊：五"]) ch.add("user", line);
        return ch;
      };
      const probe = seedChannel();
      const first = await single("小明", "第一問", probe.history());
      const overrides = typeof opts.overrides === "function" ? opts.overrides(first) : (opts.overrides ?? {});
      const h = setup(undefined, overrides);
      const ch = seedChannel();
      await ch.ask(h, "小明", "第一問");
      assert.deepStrictEqual(h.calls[0], first);
      await opts.mutate?.(h, ch);
      let sent: { speaker: string; text: string; history: ChatMessage[] };
      if (opts.last) {
        sent = await opts.last(h, ch);
      } else {
        const tr = ch.trigger("小美", "最後一問", h.epoch.value);
        await h.planner.plan(tr.speaker, tr.text, tr.history, tr.meta);
        sent = tr;
      }
      const lastLayout = h.layouts.at(-1)!;
      assert.equal(lastLayout.mode, "rebuild");
      assert.equal(lastLayout.reason, reason);
      assert.equal(lastLayout.turns, 1);
      assert.deepStrictEqual(h.calls.at(-1), await single(sent.speaker, sent.text, sent.history));
    });
  };

  await expectRebuild("沒有 meta", "呼叫端未提供訊息 ID", {
    last: async (h, ch) => {
      const tr = ch.trigger("小美", "最後一問");
      await h.planner.plan(tr.speaker, tr.text, tr.history);
      return tr;
    },
  });
  await expectRebuild("沒有 entries", "呼叫端未提供訊息 ID", {
    last: async (h, ch) => {
      const tr = ch.trigger("小美", "最後一問");
      await h.planner.plan(tr.speaker, tr.text, tr.history, { channelId: CH, triggerId: tr.meta.triggerId });
      return tr;
    },
  });
  await expectRebuild("沒有 triggerId", "呼叫端未提供訊息 ID", {
    last: async (h, ch) => {
      const tr = ch.trigger("小美", "最後一問");
      await h.planner.plan(tr.speaker, tr.text, tr.history, { channelId: CH, entries: tr.meta.entries });
      return tr;
    },
  });
  await expectRebuild("呼叫端的世代已過期", "取得脈絡後逐字稿已失效", {
    last: async (h, ch) => {
      const tr = ch.trigger("小美", "最後一問", h.epoch.value - 1);
      await h.planner.plan(tr.speaker, tr.text, tr.history, tr.meta);
      return tr;
    },
  });
  await expectRebuild("世代改變（/reset、記憶或人設指令）", "逐字稿已失效（重設、記憶或人設變更）", {
    mutate: (h) => void (h.epoch.value += 1),
  });
  await expectRebuild("閒置超過 30 分鐘", "閒置逾時", {
    mutate: (h) => void (h.clock.value += TRANSCRIPT_IDLE_TTL_MS + 1),
  });
  await expectRebuild("輪數達上限", "判斷輪數達上限", {
    overrides: { maxTurns: 2 },
    mutate: async (h, ch) => {
      await ch.ask(h, "小明", "第二問");
      assert.equal(h.layouts.at(-1)!.mode, "continue");
    },
  });
  await expectRebuild("估計 token 超過門檻", "估計 token 超過門檻", {
    overrides: (first) => ({
      maxTokens: first.reduce((sum, m) => sum + estimateMessageTokens(textOf(m)), 0) + 10,
    }),
  });
  await expectRebuild("新增對話過多", "新增對話過多", {
    overrides: { maxNewLines: 3 },
    mutate: (_h, ch) => {
      for (const line of ["己：六", "庚：七", "辛：八"]) ch.add("user", line);
    },
  });
  await expectRebuild("刪訊讓更舊的訊息進到最近 3 句", "近期對話與逐字稿銜接不上", {
    // 第一輪只送出最後 3 句（丙丁戊）；之後戊、提問與回覆都被刪掉，最近 3 句變成乙丙丁，乙不在逐字稿裡。
    mutate: (_h, ch) => void ch.log.splice(4),
  });
  await expectRebuild("近期對話對不上 entries 的尾段", "近期對話對不上訊息 ID", {
    last: async (h, ch) => {
      const tr = ch.trigger("小美", "最後一問", h.epoch.value);
      const history = [...tr.history.slice(0, -1), { role: "user" as const, content: "被編輯過的內容" }];
      await h.planner.plan(tr.speaker, tr.text, history, tr.meta);
      return { ...tr, history };
    },
  });

  // 對照組：同樣的流程沒有任何異動時是延續；閒置剛好 30 分鐘、新行數剛好等於上限也仍延續。
  const h = setup(undefined, { maxNewLines: 3 });
  const ch = new FakeChannel();
  await ch.ask(h, "小明", "第一問");
  h.clock.value += TRANSCRIPT_IDLE_TTL_MS;
  ch.add("user", "己：六");
  ch.add("user", "庚：七");
  await ch.ask(h, "小美", "第二問");
  assert.equal(h.layouts.at(-1)!.mode, "continue");
  assert.match(textOf(h.calls[1]!.at(-1)), /^新增對話：\n大肥魚：好喔\n對話：己：六\n對話：庚：七\n提問者：小美/);
});

test("RAG 判斷逐字稿：呼叫端世代過期的那一輪不提交，既有逐字稿照常延續", async () => {
  const h = setup();
  const ch = new FakeChannel();
  await ch.ask(h, "小明", "第一問");
  const stale = ch.trigger("小美", "過期的一問", h.epoch.value - 1);
  await h.planner.plan(stale.speaker, stale.text, stale.history, stale.meta);
  assert.equal(h.layouts.at(-1)!.reason, "取得脈絡後逐字稿已失效");
  await ch.ask(h, "小明", "第三問");
  assert.equal(h.layouts.at(-1)!.mode, "continue");
  // 延續自第一輪（不是過期那輪），過期那輪的提問以頻道新訊息的身分成為一行。
  assertExtends(
    h.calls[2]!,
    h.calls[0]!,
    EMPTY,
    "新增對話：\n大肥魚：好喔\n對話：小美：過期的一問\n提問者：小明\n最新提問：第三問",
  );
});

test("RAG 判斷逐字稿：enabled=false 時連續多輪都與 planRagLookup 相同，不建立狀態", async () => {
  let queued = 0;
  const h = setup(undefined, {
    enabled: false,
    runInQueue: (task) => {
      queued += 1;
      return task();
    },
  });
  const ch = new FakeChannel();
  ch.add("user", "小美：今天好冷");
  for (const text of ["第一問", "第二問", "第三問"]) {
    const history = ch.history();
    await ch.ask(h, "小明", text);
    assert.deepStrictEqual(h.calls.at(-1), await single("小明", text, history));
  }
  assert.equal(h.calls.length, 3);
  assert.equal(queued, 3);
  assert.deepStrictEqual(h.layouts, [], "舊版面不經過逐字稿判斷");
  assert.ok(h.calls.every((call) => call.length === 2 && call.every((m) => m.role !== "assistant")));
});

test("RAG 判斷逐字稿：少於 2 字的提問直接返回，不送請求也不動逐字稿", async () => {
  const h = setup();
  const ch = new FakeChannel();
  await ch.ask(h, "小明", "第一問");
  assert.deepStrictEqual(await ch.ask(h, "小美", "？", []), { queries: [], members: [] });
  assert.equal(h.calls.length, 1);
  await ch.ask(h, "小明", "第三問");
  // 那則太短的提問沒進過逐字稿，之後以頻道新訊息的身分補上。
  assertExtends(h.calls[1]!, h.calls[0]!, EMPTY, "新增對話：\n大肥魚：好喔\n對話：小美：？\n提問者：小明\n最新提問：第三問");
});

test("RAG 判斷逐字稿：請求失敗安靜降級並丟棄逐字稿；超長或非 JSON 的輸出不回灌", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const long = '{"queries":["火鍋"],' + " ".repeat(300) + '"members":[]}';
  const outputs: (string | Error)[] = [EMPTY, new Error("模型掛了"), EMPTY, long, EMPTY, "我覺得這題不用翻紀錄", EMPTY, "", EMPTY];
  const h = setup((_m, n) => {
    const out = outputs[n - 1]!;
    if (out instanceof Error) throw out;
    return out;
  });
  const ch = new FakeChannel();
  const plans: unknown[] = [];
  const histories: ChatMessage[][] = [];
  for (let i = 0; i < outputs.length; i++) {
    histories.push(ch.history());
    plans.push(await ch.ask(h, "小明", "第" + (i + 1) + "問"));
  }
  assert.deepStrictEqual(plans[1], { queries: [], members: [] }, "失敗時回傳空計畫");
  assert.equal(warn.mock.callCount(), 1);
  assert.deepStrictEqual(plans[3], { queries: ["火鍋"], members: [] }, "超長輸出的計畫照常回傳");
  assert.deepStrictEqual(plans[5], { queries: [], members: [] });
  assert.deepStrictEqual(
    h.layouts.map((l) => l.mode),
    ["rebuild", "continue", "rebuild", "continue", "rebuild", "continue", "rebuild", "continue", "rebuild"],
  );
  for (const i of [2, 4, 6, 8]) {
    assert.equal(h.layouts[i]!.reason, "尚無逐字稿");
    assert.deepStrictEqual(h.calls[i], await single("小明", "第" + (i + 1) + "問", histories[i]!));
  }
  const all = JSON.stringify(h.calls);
  assert.ok(!all.includes("我覺得這題不用翻紀錄"), "非 JSON 輸出不會出現在之後的請求");
  assert.ok(!all.includes(" ".repeat(300)), "超長輸出不會出現在之後的請求");
  assert.ok(h.calls.every((call) => call.every((m) => m.role !== "assistant" || textOf(m) === EMPTY)));
});

test("RAG 判斷逐字稿：同頻道並行的兩輪依序延續、不分叉，上一輪的觸發訊息不重複成行", async () => {
  for (const withQueue of [false, true]) {
    const engineQueue = new ChatEngine({
      persona: "你是大肥魚",
      completer: recorder().completer,
      contextTokens: 8000,
      maxOutputTokens: 500,
      historyMaxMessages: 6,
      queueMaxPending: 50,
    });
    const h = setup(
      async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return EMPTY;
      },
      withQueue ? { runInQueue: (task) => engineQueue.enqueue(task) } : {},
    );
    const ch = new FakeChannel();
    ch.add("user", "小美：今天好冷");
    await ch.ask(h, "小明", "暖身");
    // 兩則提問幾乎同時進來：第二則抓到的頻道訊息已包含第一則。
    const a = ch.trigger("小明", "並行一", h.epoch.value);
    const b = ch.trigger("小美", "並行二", h.epoch.value);
    await Promise.all([
      h.planner.plan(a.speaker, a.text, a.history, a.meta),
      h.planner.plan(b.speaker, b.text, b.history, b.meta),
    ]);
    assertExtends(h.calls[1]!, h.calls[0]!, EMPTY, "新增對話：\n大肥魚：好喔\n提問者：小明\n最新提問：並行一");
    assertExtends(h.calls[2]!, h.calls[1]!, EMPTY, "提問者：小美\n最新提問：並行二");
    // bot 對兩則提問的回覆（其中一則拆成三段）之後各成一行；兩則提問本身不再成行。
    ch.add("assistant", "回一");
    for (const part of ["回二之一", "回二之二", "回二之三"]) ch.add("assistant", part);
    await ch.ask(h, "小明", "收尾");
    assertExtends(
      h.calls[3]!,
      h.calls[2]!,
      EMPTY,
      "新增對話：\n大肥魚：回一\n大肥魚：回二之一\n大肥魚：回二之二\n大肥魚：回二之三\n提問者：小明\n最新提問：收尾",
    );
    assert.deepStrictEqual(h.layouts.map((l) => l.mode), ["rebuild", "continue", "continue", "continue"]);
  }
});

test("RAG 判斷逐字稿：較舊的提問較晚輪到時不分叉，也不把已出現過的訊息重複成行", async () => {
  const h = setup(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return EMPTY;
  });
  const ch = new FakeChannel();
  ch.add("user", "小美：今天好冷");
  const older = ch.trigger("小明", "較舊的提問", h.epoch.value);
  const newer = ch.trigger("小美", "較新的提問", h.epoch.value);
  // 較新的那則先排進佇列。
  await Promise.all([
    h.planner.plan(newer.speaker, newer.text, newer.history, newer.meta),
    h.planner.plan(older.speaker, older.text, older.history, older.meta),
  ]);
  assert.deepStrictEqual(h.calls[0], await single("小美", "較新的提問", newer.history));
  assert.match(textOf(h.calls[0]![1]), /對話：小明：較舊的提問/);
  assertExtends(h.calls[1]!, h.calls[0]!, EMPTY, "提問者：小明\n最新提問：較舊的提問");
  ch.add("assistant", "回舊");
  ch.add("assistant", "回新");
  await ch.ask(h, "小明", "收尾");
  assertExtends(h.calls[2]!, h.calls[1]!, EMPTY, "新增對話：\n大肥魚：回舊\n大肥魚：回新\n提問者：小明\n最新提問：收尾");
  const whole = h.calls[2]!.map(textOf).join("\n");
  assert.equal(whole.split("對話：小明：較舊的提問").length, 2, "較舊的提問只成行一次");
  assert.equal(whole.split("對話：小美：較新的提問").length, 1, "較新的提問只以提問的形式出現");
});

test("RAG 判斷逐字稿：請求期間世代改變不提交；resetChannel 後重建且不含 reset 前的對話", async () => {
  // 請求期間 /reset：這一輪的結果照常回傳，但逐字稿不保留。
  const h = setup((_m, n) => {
    if (n === 2) h.epoch.value += 1;
    return FENCED;
  });
  const ch = new FakeChannel();
  await ch.ask(h, "小明", "第一問");
  assert.deepStrictEqual(await ch.ask(h, "小明", "第二問"), { queries: ["火鍋"], members: ["小美"] });
  assert.equal(h.layouts.at(-1)!.mode, "continue");
  const history3 = ch.history();
  await ch.ask(h, "小明", "第三問");
  assert.equal(h.layouts.at(-1)!.reason, "尚無逐字稿");
  assert.deepStrictEqual(h.calls[2], await single("小明", "第三問", history3));

  // 接上真正的 ChatEngine：resetChannel 之後下一輪整批重建。
  const engine = new ChatEngine({
    persona: "你是大肥魚",
    completer: recorder().completer,
    contextTokens: 8000,
    maxOutputTokens: 500,
    historyMaxMessages: 6,
    queueMaxPending: 50,
  });
  const real = setup(undefined, {
    runInQueue: (task) => engine.enqueue(task),
    getEpoch: () => engine.getTranscriptEpoch(),
  });
  const ask = async (channel: FakeChannel, text: string): Promise<void> => {
    const tr = channel.trigger("小明", text, engine.getTranscriptEpoch());
    await real.planner.plan(tr.speaker, tr.text, tr.history, tr.meta);
    channel.add("assistant", "回覆：" + text);
  };
  const ch2 = new FakeChannel();
  ch2.add("user", "小美：reset 前的秘密");
  await ask(ch2, "reset 前第一問");
  await ask(ch2, "reset 前第二問");
  assert.equal(real.layouts.at(-1)!.mode, "continue");
  engine.resetChannel(CH);
  ch2.log = []; // Discord 層會濾掉 /reset 之前的訊息
  await ask(ch2, "reset 後第一問");
  assert.equal(real.layouts.at(-1)!.reason, "逐字稿已失效（重設、記憶或人設變更）");
  assert.deepStrictEqual(real.calls[2], await single("小明", "reset 後第一問", []));
  await ask(ch2, "reset 後第二問");
  assert.equal(real.layouts.at(-1)!.mode, "continue");
  assert.ok(!JSON.stringify(real.calls.slice(2)).includes("reset 前"), "reset 之後的請求不含 reset 前的內容");
});

test("RAG 判斷逐字稿：超過頻道上限時淘汰最久沒用的那份", async () => {
  const h = setup(undefined, { maxChannels: 2 });
  const channels = { a: new FakeChannel("a"), b: new FakeChannel("b"), c: new FakeChannel("c") };
  const modeAfter = async (key: keyof typeof channels): Promise<string> => {
    await channels[key].ask(h, "小明", "提問");
    return h.layouts.at(-1)!.mode;
  };
  assert.equal(await modeAfter("a"), "rebuild");
  assert.equal(await modeAfter("b"), "rebuild");
  assert.equal(await modeAfter("a"), "continue"); // a 變成最近使用
  assert.equal(await modeAfter("c"), "rebuild"); // 淘汰 b
  assert.equal(await modeAfter("a"), "continue");
  assert.equal(await modeAfter("b"), "rebuild"); // b 已被淘汰；這次淘汰 c
  assert.equal(await modeAfter("a"), "continue");
  assert.equal(await modeAfter("c"), "rebuild");
});

test("ragPlannerTokenLimit：min(2000, 0.85 ×（context − 輸出額度 − 128）)", () => {
  assert.equal(ragPlannerTokenLimit(4096, 512), 2000);
  assert.equal(ragPlannerTokenLimit(1024, 512), Math.floor(0.85 * (1024 - 512 - 128)));
  assert.equal(ragPlannerTokenLimit(512, 512), 0);
});

test("buildTextReplyContext：把 channelId、entries、triggerId 與世代傳進 planRag", async () => {
  const seen: unknown[][] = [];
  const sources = {
    memoryStore: { list: () => [], findPublicByMemberNames: () => [] },
    planRag: async (...args: unknown[]) => {
      seen.push(args);
      return { queries: [], members: [] };
    },
  };
  const history: ChatMessage[] = [{ role: "user", content: "小美：嗨" }];
  const entries = [{ id: "11", role: "user" as const, content: "小美：嗨" }];
  const base = {
    guildId: "g1",
    channelId: CH,
    authorId: "u1",
    speaker: "小明",
    baseText: "還記得火鍋嗎",
    isMemoryChannel: false,
    historyOverride: history,
  };
  await buildTextReplyContext(sources, { ...base, historyEntries: entries, triggerId: "12", transcriptEpoch: 7 });
  await buildTextReplyContext(sources, base);
  assert.deepStrictEqual(seen, [
    ["小明", "還記得火鍋嗎", history, { channelId: CH, entries, triggerId: "12", epoch: 7 }],
    ["小明", "還記得火鍋嗎", history, { channelId: CH }],
  ]);
});
