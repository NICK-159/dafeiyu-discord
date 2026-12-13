import { test } from "node:test";
import assert from "node:assert/strict";
import { studioEnvironment } from "../src/studio-start.js";

test("Studio 啟動器保留 Windows 程序需要的變數，不繼承 Bot 的憑證", () => {
  const allowed = { Path: "path", SystemRoot: "windows", DAFEIYU_STUDIO_PORT: "1234" };
  assert.deepEqual(studioEnvironment({
    ...allowed, DISCORD_TOKEN: "test", LLM_API_KEY: "test", OTHER_SECRET: "test", NODE_OPTIONS: "test",
  }), allowed);
});
