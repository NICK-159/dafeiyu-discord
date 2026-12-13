import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readerServer } from "../src/threads-http.js";
import { readerVersion } from "../src/threads-version.js";
import { ensureLocalReader, probe } from "../src/threads-start.js";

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

test("版本不同時等查詢結束，由 Reader 核對磁碟版本並自行退場，啟動一次後沿用", async t => {
  const current = readerVersion(".");
  const old = "0".repeat(64);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const server = readerServer(config.key, async () => { entered(); await gate; return [{}]; },
    { version: old, installed: () => current });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const next = readerServer(config.key, async () => [], { version: current, installed: () => current });
  t.after(() => { release(); server.close(); next.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const local = { ...config, url: "http://127.0.0.1:" + addr.port };
  assert.equal(await probe(local, old), "ready");
  assert.equal(await probe(local, "unrelated"), "conflict");
  assert.equal(await probe({ ...local, key: "y".repeat(32) }, current), "conflict");
  const request = fetch(local.url + "/threads/trending", { headers: { Authorization: "Bearer " + local.key } });
  await reading;
  assert.equal(await probe(local, current), "busy");
  release();
  assert.equal((await request).status, 200);
  let starts = 0;
  const run = () => ensureLocalReader(".", config, () => {
    starts++;
    next.listen(addr.port, "127.0.0.1");
  }, (_, version) => probe(local, version), async () => assert.fail("新版不應停止其他程序"));
  assert.deepEqual(await Promise.all([run(), run()]), ["ready", "ready"]);
  assert.equal(server.listening, false);
  assert.equal(await run(), "ready");
  assert.equal(starts, 1);
});

test("無版本 Reader 僅遷移一次，未確認舊服務離開不啟動新服務", async () => {
  let attempts = 0, starts = 0;
  const run = (verified: boolean) => {
    let legacy = true;
    return ensureLocalReader(".", config, () => { starts++; },
      async () => legacy ? "legacy" : starts ? "ready" : "absent",
      async () => { attempts++; legacy = !verified; return verified; });
  };
  assert.equal(await run(false), "legacy");
  assert.equal(starts, 0);
  assert.equal(await run(true), "ready");
  assert.equal(starts, 1);
  assert.equal(attempts, 2);
});
