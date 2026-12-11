import assert from "node:assert/strict";
import test from "node:test";
import { format } from "node:util";
import { formatLogTimestamp, installConsoleTimestamps, prefixLogLines } from "../src/core/log-timestamp.js";

// 全部使用注入的假 console 與固定時間，不更動全域 console。

const FIXED = new Date(2026, 11, 11, 23, 15, 42);
const STAMP = "[2026-12-11 23:15:42]";

type Method = "log" | "info" | "warn" | "error" | "debug";

function fakeConsole(): { target: Console; calls: Array<[Method, unknown[]]> } {
  const calls: Array<[Method, unknown[]]> = [];
  const record =
    (method: Method) =>
    (...args: unknown[]): void =>
      void calls.push([method, args]);
  const target = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    debug: record("debug"),
  };
  return { target: target as unknown as Console, calls };
}

const install = (target: Console): (() => void) => installConsoleTimestamps({ target, now: () => FIXED });

test("formatLogTimestamp 以本地時間輸出並補零", () => {
  assert.equal(formatLogTimestamp(new Date(2026, 0, 5, 3, 4, 9)), "[2026-01-05 03:04:09]");
  assert.equal(formatLogTimestamp(FIXED), STAMP);
  assert.equal(formatLogTimestamp(new Date(2026, 11, 31, 0, 0, 0)), "[2026-12-31 00:00:00]");
});

test("prefixLogLines 替每一行加上前綴，空白行只留前綴", () => {
  assert.equal(prefixLogLines("[t]", "單行"), "[t] 單行");
  assert.equal(prefixLogLines("[t]", "第一行\n第二行"), "[t] 第一行\n[t] 第二行");
  assert.equal(prefixLogLines("[t]", "上\n\n下"), "[t] 上\n[t]\n[t] 下");
});

test("installConsoleTimestamps：單行訊息加上時間前綴，且只以一個字串參數交給原方法", () => {
  const { target, calls } = fakeConsole();
  install(target);
  target.log("[llm] 主對話｜prompt 3254");
  assert.deepEqual(calls, [["log", [`${STAMP} [llm] 主對話｜prompt 3254`]]]);
});

test("installConsoleTimestamps：多個參數的格式化結果與 util.format 一致", () => {
  const { target, calls } = fakeConsole();
  install(target);
  const error = new Error("壞了");
  target.log("a %s b %d", "x", 42, { k: 1 });
  target.warn("[discord] 產生回覆失敗：", error.message);
  target.log();
  assert.deepEqual(calls, [
    ["log", [`${STAMP} ${format("a %s b %d", "x", 42, { k: 1 })}`]],
    ["warn", [`${STAMP} [discord] 產生回覆失敗： 壞了`]],
    ["log", [STAMP]],
  ]);
});

test("installConsoleTimestamps：多行訊息（含物件與錯誤堆疊）每一行都有前綴", () => {
  const { target, calls } = fakeConsole();
  install(target);
  target.log("第一行\n第二行\n第三行");
  assert.deepEqual(calls[0], ["log", [`${STAMP} 第一行\n${STAMP} 第二行\n${STAMP} 第三行`]]);

  const error = new Error("壞了");
  target.error("失敗：", error);
  const text = String(calls[1]![1][0]);
  const lines = text.split("\n");
  assert.ok(lines.length > 1, "錯誤堆疊應該是多行");
  for (const line of lines) assert.ok(line.startsWith(STAMP), `缺少前綴：${line}`);
});

test("installConsoleTimestamps：只有一個字串參數時，內含的 % 原樣輸出", () => {
  const { target, calls } = fakeConsole();
  install(target);
  target.log("快取 100% 命中 %s %d %%");
  assert.deepEqual(calls, [["log", [`${STAMP} 快取 100% 命中 %s %d %%`]]]);
});

test("installConsoleTimestamps：重複安裝不會雙重前綴，還原後恢復原本的方法", () => {
  const { target, calls } = fakeConsole();
  const originalLog = target.log;
  const restore = install(target);
  const restoreAgain = install(target);
  assert.equal(restoreAgain, restore);
  target.log("一次");
  assert.deepEqual(calls, [["log", [`${STAMP} 一次`]]]);

  restore();
  assert.equal(target.log, originalLog);
  target.log("還原後", 1);
  assert.deepEqual(calls[1], ["log", ["還原後", 1]]);
  // 還原可重複呼叫；還原後可以再安裝一次
  restore();
  const restoreThird = install(target);
  target.log("再裝");
  assert.deepEqual(calls[2], ["log", [`${STAMP} 再裝`]]);
  restoreThird();
  assert.equal(target.log, originalLog);
});

test("installConsoleTimestamps：log／info／warn／error／debug 各自轉到對應的原方法", () => {
  const { target, calls } = fakeConsole();
  install(target);
  target.log("a");
  target.info("b");
  target.warn("c");
  target.error("d");
  target.debug("e");
  assert.deepEqual(calls, [
    ["log", [`${STAMP} a`]],
    ["info", [`${STAMP} b`]],
    ["warn", [`${STAMP} c`]],
    ["error", [`${STAMP} d`]],
    ["debug", [`${STAMP} e`]],
  ]);
});

test("installConsoleTimestamps：每次輸出時才取時間", () => {
  const { target, calls } = fakeConsole();
  let current = new Date(2026, 11, 11, 23, 59, 59);
  installConsoleTimestamps({ target, now: () => current });
  target.log("前");
  current = new Date(2026, 11, 12, 0, 0, 0);
  target.log("後");
  assert.deepEqual(calls.map(([, args]) => args[0]), ["[2026-12-11 23:59:59] 前", "[2026-12-12 00:00:00] 後"]);
});
