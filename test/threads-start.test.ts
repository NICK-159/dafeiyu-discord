import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readerServer } from "../src/threads-http.js";
import { ensureLocalReader } from "../src/threads-start.js";

const config = { url: "http://127.0.0.1:8787", key: "x".repeat(32) };

test("本機 Reader 首次啟動、同時請求及重複啟動共用一次", async () => {
  let starts = 0;
  const run = () =>
    ensureLocalReader(
      ".",
      config,
      () => {
        starts++;
      },
      async () => (starts ? "ready" : "absent"),
    );
  assert.deepEqual(await Promise.all([run(), run()]), ["ready", "ready"]);
  assert.equal(await run(), "ready");
  assert.equal(starts, 1);
});

test("停用、容器、埠被占用或驗證失敗均不啟動其他程序", async () => {
  const start = () => assert.fail("不應啟動");
  const check = async (): Promise<never> => assert.fail("不應探測");
  assert.equal(await ensureLocalReader(".", undefined, start, check), "external");
  assert.equal(
    await ensureLocalReader(".", { ...config, url: "http://threads-reader:8787" }, start, check),
    "external",
  );
  assert.equal(await ensureLocalReader(".", config, start, async () => "conflict"), "conflict");
});

test("健康檢查需要金鑰且不執行瀏覽器查詢", async (t) => {
  let calls = 0;
  const server = readerServer(config.key, async () => {
    calls++;
    return [];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/threads/health";
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { Authorization: "Bearer " + config.key } });
  assert.deepEqual(await response.json(), { service: "threads-reader" });
  assert.equal(calls, 0);
});
