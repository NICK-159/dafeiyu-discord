import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { PROJECT_ROOT } from "../src/config.js";

test("CLI 在管線結束後仍完成多輪回覆，且不對已關閉的 readline 提示輸入", async () => {
  const received: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: `測試回覆${received.length}` } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", "--cli"], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        MEMORY_ENABLED: "false",
        TOOLS_ENABLED: "false",
        SEARCH_PROVIDER: "",
        LLM_API_URL: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        LLM_MODEL: "test-model",
        LLM_API_KEY: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    // 只防卡死、不量啟動速度：子程序要用 tsx 載入整個程式，機器忙碌時實測會超過 10 秒
    const timer = setTimeout(() => child.kill(), 60_000);
    try {
      const closed = once(child, "close");
      child.stdin.end("你好\n再問一次\n/exit\n");
      const [code] = await closed;
      assert.equal(code, 0, stderr);
      assert.equal(received.length, 2);
      assert.match(stdout, /測試回覆1/);
      assert.match(stdout, /測試回覆2/);
      // 終端機模式不安裝 log 時間前綴
      assert.doesNotMatch(stdout, /^\[\d{4}-/m);
      assert.equal(stderr, "");
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
