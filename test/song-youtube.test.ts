import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { SongError, processFailure, songMessage } from "../src/voice/song-error.js";
import { SongYouTube } from "../src/voice/song-youtube.js";
import { SongEstimate, SongTimings } from "../src/voice/song-eta.js";
import { SongJobs } from "../src/voice/song-jobs.js";
import { GiantRvcRenderer, singingScriptFingerprint, songWorkerScripts, workerProgress } from "../src/voice/song-renderer.js";

const signal = new AbortController().signal;
const minute = 60000;
const hour = 60 * minute;
const song = { title: "測試歌曲", videoId: "UsjsYMo3O1Q" };
const url = "https://www.youtube.com/watch?v=" + song.videoId + "&list=RD";
const link = "https://youtu.be/" + song.videoId;
const hit = JSON.stringify({ id: song.videoId, title: song.title, duration: 30 });

function mixWav(bytes: number) {
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

// 以 Node 冒充 Python 常駐程序：每個請求記下行程編號，換聲階段留下混音與診斷檔。
const fakeWorker = `const fs = require("node:fs"), path = require("node:path");
console.log("DFY:ready");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { stage, job } = JSON.parse(line);
  fs.appendFileSync(path.join(job, "calls.txt"), process.pid + " " + stage + "\\n");
  if (stage === "rvc") {
    fs.writeFileSync(path.join(job, "mix.wav"), Buffer.from("${mixWav(3840).toString("base64")}", "base64"));
    fs.writeFileSync(path.join(job, "render.json"), JSON.stringify({ seconds: 0.02, register: { k0: 1 } }));
  }
  console.log("DFY:done");
});
`;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "song-yt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = path.join(dir, "youtube.sqlite");
  const config = path.join(dir, "config.json");
  const models = ["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"]
    .map(f => path.join(dir, "assets", f));
  for (const file of models) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
  const settings = {
    giantPython: dir, giantYaml: config, giantWeights: config, giantImports: [], rvcPython: dir,
    rvcRoot: dir, rvcIndex: config, songs: [], youtube: true,
    // 快取命中時會查歌詞，測試不可真的連網。
    lyrics: false,
  };
  await writeFile(config, JSON.stringify(settings));
  // 腳本放在暫存目錄，測試可以改動內容而不碰到真正的轉唱腳本。
  const scripts = path.join(dir, "scripts");
  await mkdir(scripts);
  for (const [name, body] of [["giant_rvc.py", "giant"], ["guided_rvc.py", "guided"],
    ["unified_worker.py", fakeWorker], ["test_giant_rvc.py", "test"]] as const) {
    await writeFile(path.join(scripts, name), body);
  }
  return { dir, config, db, models, settings, scripts };
}

test("查歌及下載共用冷卻，排隊中的請求不會送出，重啟仍有效並逐次延長", async t => {
  const { db } = await fixture(t);
  let now = Date.now();
  let requests = new SongYouTube(db, () => now);
  let calls = 0;
  const blocked = async () => {
    calls++;
    throw processFailure("yt-dlp", {}, "Sign in to confirm you’re not a bot");
  };
  for (const minutes of [1, 3, 5, 10, 30, 30]) {
    const resumeAt = now + minutes * minute;
    await Promise.all([
      assert.rejects(requests.request("lookup", signal, blocked), { kind: "verification", resumeAt }),
      assert.rejects(requests.request("download", signal, blocked), { kind: "cooldown", resumeAt }),
    ]);
    requests.close();
    requests = new SongYouTube(db, () => now);
    now = resumeAt - 1;
    await assert.rejects(requests.request("lookup", signal, blocked), { kind: "cooldown" });
    now++;
  }
  assert.equal(calls, 6);
  now += 24 * hour;
  await assert.rejects(requests.request("download", signal, async () => { throw new SongError("limited"); }),
    { kind: "limited", resumeAt: now + minute });
  requests.close();
  assert.match(songMessage(new SongError("cooldown", Date.now() + minute))!, /1 分鐘/);
});

test("舊版冷卻從原觸發時間換算，重開不重算，保留下載間隔", async t => {
  for (const [hours, minutes, next] of [[1, 1, 3], [2, 3, 5], [4, 5, 10], [8, 10, 30], [1 / 60, 1, 3]] as const) {
    const { db } = await fixture(t);
    const start = Date.now();
    const old = new DatabaseSync(db);
    old.exec("CREATE TABLE limits(singleton INTEGER PRIMARY KEY, resume INTEGER, hours INTEGER, nextDownload INTEGER)");
    old.prepare("INSERT INTO limits VALUES(1,?,?,?)").run(start + hours * hour, hours, start + 10000);
    old.close();
    const resumeAt = start + minutes * minute;
    const requests = new SongYouTube(db, () => resumeAt - 1);
    await assert.rejects(requests.request("lookup", signal, async () => {}), { kind: "cooldown", resumeAt });
    requests.close();
    const check = new DatabaseSync(db, { readOnly: true });
    assert.equal(check.prepare("SELECT nextDownload FROM limits").get()?.nextDownload, start + 10000);
    check.close();
    const reopened = new SongYouTube(db, () => resumeAt);
    await assert.rejects(reopened.request("download", signal, async () => { throw new SongError("limited"); }),
      { kind: "limited", resumeAt: resumeAt + next * minute });
    reopened.close();
  }
});

test("下載工作不重疊，網路異常最多重試三次，搜尋維持一次", async t => {
  const { db } = await fixture(t);
  let now = Date.now();
  const start = now;
  const requests = new SongYouTube(db, () => now, async ms => { now += ms; }, () => 0);
  const calls: number[] = [];
  const work = async () => {
    calls.push(now - start);
    await setImmediate();
    now += 2000;
    if (calls.length > 1) throw new SongError("network");
  };
  await Promise.all([
    requests.request("download", signal, work),
    assert.rejects(requests.request("download", signal, work), { kind: "network" }),
  ]);
  assert.deepEqual(calls, [0, 12000, 24000, 56000, 118000]);
  const times: number[] = [];
  await requests.request("lookup", signal, async () => {
    times.push(now - start);
    if (times.length === 1) throw new SongError("timeout");
  });
  assert.deepEqual(times, [120000, 130000]);
  requests.close();
});

test("私人、年齡限制、影片不存在不重試，也不會連帶封鎖其他歌曲", async t => {
  const { db } = await fixture(t);
  const requests = new SongYouTube(db);
  let calls = 0;
  for (const [message, kind] of [
    ["Private video", "private"], ["Sign in to confirm your age", "restricted"], ["Video unavailable", "unavailable"],
  ]) {
    await assert.rejects(requests.request("lookup", signal, async () => {
      calls++;
      throw processFailure("yt-dlp", {}, message);
    }), { kind });
  }
  assert.equal(calls, 3);
  assert.equal(processFailure("yt-dlp", {}, "HTTP Error 503").kind, "network");
  assert.equal(processFailure("yt-dlp", {}, "timed out. HTTP Error 429").kind, "limited");
  requests.close();
});

test("同一影片不同網址合併查詢，一人取消不影響另一人，影片與歌名資訊保存 24 小時", async t => {
  const { config, db } = await fixture(t);
  let calls = 0;
  const renderer = new GiantRvcRenderer(config, async () => {
    calls++;
    await setImmediate();
    return hit;
  });
  const controller = new AbortController();
  const first = renderer.find(link, controller.signal);
  const second = renderer.find(url, signal);
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  assert.deepEqual(await second, song);
  assert.deepEqual(await renderer.find(song.title, signal), song);
  assert.equal(calls, 1);
  renderer.close();
  let now = Date.now();
  const cache = new SongYouTube(db, () => now);
  assert.equal(cache.recall(song.videoId, "")?.fresh, true);
  cache.remember(song, "其他搜尋詞");
  now += 24 * hour - 1;
  assert.equal(cache.recall(undefined, "其他搜尋詞")?.fresh, true);
  now++;
  assert.equal(cache.recall(undefined, "其他搜尋詞")?.fresh, false);
  assert.equal(cache.recall(song.videoId, "")?.fresh, false);
  cache.close();
});

test("主唱校音只切換 RVC 入口，Giant 分軌沿用相同腳本", () => {
  const giant = path.resolve("scripts/singing/giant_rvc.py");
  const rvc = path.resolve("scripts/singing/guided_rvc.py");
  assert.deepEqual(songWorkerScripts(), { giant, rvc });
  assert.deepEqual(songWorkerScripts(true), { giant, rvc });
  assert.deepEqual(songWorkerScripts(false), { giant, rvc: giant });
});

test("離線轉唱快取區分換聲版本與主唱校音模式，校音預設開啟", async t => {
  const { config, dir, db, models, settings, scripts } = await fixture(t);
  const cache = new SongYouTube(db);
  await assert.rejects(cache.request("lookup", signal, async () => { throw new SongError("verification"); }));
  cache.close();
  // 腳本指紋：非測試的 .py 依檔名排序，逐檔取檔名與內容摘要。
  const print = createHash("sha256");
  for (const name of ["giant_rvc.py", "guided_rvc.py", "unified_worker.py"]) {
    const digest = createHash("sha256").update(await readFile(path.join(scripts, name), "utf8")).digest("hex");
    print.update(JSON.stringify([name, digest]));
  }
  const fingerprint = print.digest("hex");
  assert.equal(await singingScriptFingerprint(scripts), fingerprint);
  const hashes = ["giant-rvc-c-v2", "giant-rvc-c-v3"].map(version =>
    createHash("sha256").update(version).update(song.videoId).update(fingerprint)
      .update("batch2").update("register-plan-v1").update("merged").update("lufs:default"));
  for (const file of [config, config, config, ...models]) {
    const info = await stat(file);
    for (const hash of hashes) hash.update(JSON.stringify([file, info.size, info.mtimeMs]));
  }
  const [oldOutput, output] = hashes.map(hash => path.join(dir, "cache", hash.digest("hex") + ".wav"));
  await mkdir(path.dirname(output));
  const wav = mixWav(192000);
  const alternate = path.join(dir, "mode.json");
  const offline = async () => assert.fail("不能連網");
  await writeFile(oldOutput, wav);
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: false }));
  const stale = new GiantRvcRenderer(alternate, offline, scripts);
  try {
    await assert.rejects(stale.render(song, signal), { kind: "cooldown" });
  } finally { stale.close(); }
  // 保持模型檔的路徑、大小及修改時間相同，只有校音選項不同。
  await writeFile(output, wav);
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: true }));
  for (const file of [config, alternate]) {
    const guided = new GiantRvcRenderer(file, offline, scripts);
    try {
      await assert.rejects(guided.find(url, signal), { kind: "cooldown" });
      await assert.rejects(guided.render(song, signal), { kind: "cooldown" });
    } finally { guided.close(); }
  }
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: false }));
  const renderer = new GiantRvcRenderer(alternate, offline, scripts);
  const selected = await renderer.find(url, signal);
  assert.ok(selected && "videoId" in selected);
  assert.equal(selected.videoId, song.videoId);
  assert.match(selected.title, new RegExp(song.videoId));
  const pcm = await renderer.render(selected, signal);
  assert.equal(pcm.length, 192000);
  // 長歌只驗證標頭即可確認快取命中，不需要把整首 PCM 載入記憶體。
  for (const bytes of [192000 / 2, 192000 * 362]) {
    wav.writeUInt32LE(bytes + 36, 4);
    wav.writeUInt32LE(bytes, 40);
    await writeFile(output, wav.subarray(0, 44));
    await truncate(output, 44 + bytes);
    assert.deepEqual(await renderer.find(url, signal), selected);
  }
  wav.writeUInt32LE(0, 40);
  await writeFile(output, wav.subarray(0, 44));
  await assert.rejects(renderer.find(url, signal), { kind: "cooldown" });
  await writeFile(output, wav.subarray(0, 50));
  await assert.rejects(renderer.find(url, signal), { kind: "cooldown" });
  renderer.close();
});

test("二次分離只在模型完整時自動啟用，與原校音模式分開快取", async t => {
  const { dir, settings } = await fixture(t);
  const config = path.join(dir, "mode.json");
  const giantWeights = path.join(dir, "giant", "G.ckpt");
  const root = path.join(dir, "lead15");
  await mkdir(path.dirname(giantWeights));
  await writeFile(giantWeights, "fixture");
  await mkdir(root);
  await writeFile(path.join(root, "A.yaml"), "fixture");
  const select = async (options: Record<string, unknown> = {}) => {
    await writeFile(config, JSON.stringify({ ...settings, giantWeights, ...options }));
    const renderer = new GiantRvcRenderer(config);
    try {
      return {
        giant: renderer["workerArgs"]("giant"), rvc: renderer["workerArgs"]("rvc"),
        cache: await renderer["cachePath"](song),
      };
    } finally { renderer.close(); }
  };
  const original = await select();
  assert.deepEqual(original.giant, [songWorkerScripts().giant, "giant", config]);
  assert.deepEqual(original.rvc, [songWorkerScripts().rvc, "rvc", config]);
  for (const invalid of [true, "lead15", root]) {
    await assert.rejects(select({ secondLeadDir: invalid }), /secondLeadDir/);
  }
  await writeFile(path.join(root, "A.ckpt"), "fixture");
  const auto = await select();
  const flags = ["--second-lead", root];
  assert.deepEqual(auto.giant, [path.resolve("scripts/singing/duet_giant.py"), "giant", config, ...flags]);
  assert.deepEqual(auto.rvc, [songWorkerScripts().rvc, "rvc", config, ...flags]);
  assert.notEqual(auto.cache, original.cache);
  assert.deepEqual(await select({ secondLeadDir: root }), auto);
  assert.deepEqual(await select({ secondLeadDir: false }), original);
  const legacy = await select({ guideLeadPitch: false });
  assert.deepEqual(legacy.giant, original.giant);
  assert.deepEqual(legacy.rvc, [songWorkerScripts().giant, "rvc", config]);
  const single = await select({ residentBatch: false });
  assert.deepEqual(single.giant, auto.giant);
  assert.deepEqual(single.rvc, auto.rvc);
  await writeFile(path.join(root, "A.ckpt"), "new weights");
  const updated = await select();
  assert.notEqual(updated.cache, auto.cache);
  await writeFile(path.join(root, "A.yaml"), "new yaml");
  assert.notEqual((await select()).cache, updated.cache);
  assert.deepEqual(await select({ secondLeadDir: false }), original);
});

test("常駐雙重分離只依本次工作的計畫多跑一輪，取消時不執行下一步", async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  await writeFile(path.join(dir, "A.ckpt"), "fixture");
  await writeFile(path.join(dir, "A.yaml"), "fixture");
  await writeFile(config, JSON.stringify({ ...settings, secondLeadDir: dir }));
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const calls: string[] = [];
  const job = path.join(dir, "render-test");
  await mkdir(job);
  let plan = false;
  let cancel: AbortController | undefined;
  const worker = {
    close() {},
    async run(req: { stage: string; job: string }, _signal: AbortSignal, report: (line: string) => void) {
      assert.equal(req.job, job);
      calls.push(req.stage);
      if (calls.length === 2 && plan) await writeFile(path.join(job, "duet-plan.npz"), "fixture");
      if (calls.length === 3) {
        report("DFY:refine");
        report("DFY:refine:1:2");
        cancel?.abort();
      }
    },
  };
  renderer["unified"] = worker as unknown as GiantRvcRenderer["unified"];
  renderer["unifiedScripts"] = await singingScriptFingerprint(scripts);
  const progress: string[] = [];
  const run = () => renderer["infer"](job, new SongEstimate(new SongTimings(), 180),
    cancel?.signal ?? signal, label => progress.push(label));
  try {
    await run();
    assert.deepEqual(calls.splice(0), ["giant", "rvc"]);
    plan = true;
    await run();
    assert.deepEqual(calls.splice(0), ["giant", "rvc", "giant", "rvc"]);
    assert.ok(progress.some(label => label.includes("二次分離 50%")));
    cancel = new AbortController();
    await assert.rejects(run(), { name: "AbortError" });
    assert.deepEqual(calls, ["giant", "rvc", "giant"]);
  } finally { renderer.close(); }
});

test("拒絕以字串設定主唱校音，避免與 Python 的開關判斷不一致", async t => {
  const { config, settings } = await fixture(t);
  await writeFile(config, JSON.stringify({ ...settings, guideLeadPitch: "false" }));
  assert.throws(() => new GiantRvcRenderer(config), /唱歌設定/);
});

test("腳本內容改變才換快取鍵，修改時間、測試檔與所在目錄都不影響", async t => {
  const { dir, config, scripts } = await fixture(t);
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const key = () => renderer["cachePath"](song);
  const worker = path.join(scripts, "unified_worker.py");
  try {
    const original = await key();
    await utimes(worker, new Date(), new Date(Date.now() + 60000));
    await writeFile(path.join(scripts, "test_giant_rvc.py"), "changed");
    await writeFile(path.join(scripts, "README.md"), "changed");
    await mkdir(path.join(scripts, "fixtures.py"));
    assert.equal(await key(), original);
    // 換 worktree 或重新 checkout：路徑和修改時間都不同，內容相同就沿用快取。
    const copy = path.join(dir, "checkout");
    await cp(scripts, copy, { recursive: true });
    const moved = new GiantRvcRenderer(config, undefined, copy);
    try {
      assert.equal(await moved["cachePath"](song), original);
    } finally { moved.close(); }
    await writeFile(worker, fakeWorker + "// changed");
    const changed = await key();
    assert.notEqual(changed, original);
    await writeFile(worker, fakeWorker);
    assert.equal(await key(), original);
    // git 在 Windows 上 checkout 會把換行換成 CRLF。同一份 commit 不能因此換鍵。
    assert.ok(fakeWorker.includes("\n") && !fakeWorker.includes("\r"));
    await writeFile(worker, fakeWorker.replaceAll("\n", "\r\n"));
    assert.equal(await key(), original);
    await writeFile(worker, fakeWorker);
    // 新增的模組（例如 voice_range.py、mastering.py）不必登記就會算進去。
    await writeFile(path.join(scripts, "voice_range.py"), "CEIL = 784.");
    assert.notEqual(await key(), original);
    assert.notEqual(await key(), changed);
  } finally { renderer.close(); }
});

test("常駐程序不因磁碟上的腳本更新而重啟，快取鍵跟著它啟動時載入的版本", async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  await writeFile(config, JSON.stringify({ ...settings, rvcPython: process.execPath }));
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const job = path.join(dir, "render-test");
  await mkdir(job);
  const labels: string[] = [];
  const run = () => renderer["infer"](job, new SongEstimate(new SongTimings(), 180), signal, label => labels.push(label));
  const key = () => renderer["cachePath"](song);
  const pids = async () => (await readFile(path.join(job, "calls.txt"), "utf8")).trim().split("\n")
    .map(line => line.split(" ")[0]);
  const worker = path.join(scripts, "unified_worker.py");
  try {
    const loaded = await singingScriptFingerprint(scripts);
    const original = await key();
    assert.equal(await run(), loaded);
    const first = renderer["unified"];
    assert.ok(first);
    assert.equal(renderer["unifiedScripts"], loaded);
    assert.equal(await key(), original);
    // 機器人執行中，磁碟上的模組更新了，入口甚至是改到一半、無法執行的狀態。
    await writeFile(path.join(scripts, "voice_range.py"), "CEIL = 784.");
    await writeFile(worker, "syntax error (");
    assert.notEqual(await singingScriptFingerprint(scripts), loaded);
    // 原本正常的常駐程序繼續服務，成品記在它實際載入的版本下。
    assert.equal(await run(), loaded);
    assert.equal(renderer["unified"], first);
    assert.equal(new Set(await pids()).size, 1);
    assert.equal(labels.filter(label => label.includes("常駐模型")).length, 1);
    assert.equal(await key(), original);
    // 沒有常駐程序的實例（例如剛重新啟動）讀到的是磁碟上的版本。
    const fresh = new GiantRvcRenderer(config, undefined, scripts);
    let disk: string;
    try {
      disk = await fresh["cachePath"](song);
    } finally { fresh.close(); }
    assert.notEqual(disk, original);
    // 常駐程序結束後才改用磁碟上的腳本。半成品起不來，這時點歌才會失敗。
    renderer["release"]();
    assert.equal(first["closed"], true);
    assert.equal(await key(), disk);
    await assert.rejects(run(), { kind: "inference" });
    assert.equal(renderer["unified"], undefined);
    await writeFile(worker, fakeWorker);
    const updated = await singingScriptFingerprint(scripts);
    assert.equal(await run(), updated);
    assert.equal(renderer["unifiedScripts"], updated);
    const seen = await pids();
    assert.equal(seen.length, 6);
    assert.equal(new Set(seen).size, 2);
    assert.notEqual(seen[5], seen[0]);
    assert.notEqual(await key(), original);
  } finally { renderer.close(); }
});

test("常駐程序啟動途中腳本被改過就重啟一次，仍在變動則放棄這首", async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  await writeFile(config, JSON.stringify({ ...settings, rvcPython: process.execPath }));
  // 冒充的常駐程序在建立之後、就緒之前改一支模組，等於 Python 讀模組的途中腳本被換掉。
  const editing = (always: boolean) => fakeWorker.replace('console.log("DFY:ready");', `const dir = path.dirname(__dirname);
fs.appendFileSync(path.join(dir, "spawned.txt"), process.pid + "\\n");
if (${always} || !fs.existsSync(path.join(dir, "edited"))) {
  fs.writeFileSync(path.join(dir, "edited"), "");
  fs.appendFileSync(path.join(__dirname, "voice_range.py"), "CEIL = 784.\\n");
}
console.log("DFY:ready");`);
  const worker = path.join(scripts, "unified_worker.py");
  const spawned = async () => (await readFile(path.join(dir, "spawned.txt"), "utf8")).trim().split("\n");
  const job = path.join(dir, "render-test");
  await mkdir(job);
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const run = () => renderer["infer"](job, new SongEstimate(new SongTimings(), 180), signal, () => {});
  try {
    await writeFile(worker, editing(false));
    const before = await singingScriptFingerprint(scripts);
    const used = await run();
    const after = await singingScriptFingerprint(scripts);
    assert.notEqual(after, before);
    // 第一個程序載入的版本對不上啟動前的指紋，換第二個；記下的指紋是它啟動前、也是就緒後的內容。
    assert.equal(used, after);
    assert.equal(renderer["unifiedScripts"], after);
    const pids = await spawned();
    assert.equal(pids.length, 2);
    const calls = (await readFile(path.join(job, "calls.txt"), "utf8")).trim().split("\n");
    assert.deepEqual(calls, [pids[1] + " giant", pids[1] + " rvc"]);
    // 每次啟動腳本都在變：試兩次就停，不留下版本不明的常駐程序，也不產生成品。
    renderer["release"]();
    await rm(path.join(dir, "spawned.txt"));
    await rm(path.join(job, "calls.txt"));
    await writeFile(worker, editing(true));
    await assert.rejects(run(), { kind: "inference" });
    assert.equal((await spawned()).length, 2);
    assert.equal(renderer["unified"], undefined);
    await assert.rejects(stat(path.join(job, "calls.txt")), { code: "ENOENT" });
  } finally { renderer.close(); }
});

const ffmpegMissing = spawnSync("ffmpeg", ["-version"], { windowsHide: true }).status !== 0 && "需要 ffmpeg";

test("點歌後、轉唱前腳本換版：成品只存進實際執行版本的鍵", { skip: ffmpegMissing }, async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  const local = { title: "本機歌", file: path.join(dir, "local.wav") };
  await writeFile(local.file, mixWav(19200));
  await writeFile(config, JSON.stringify({ ...settings, rvcPython: process.execPath, youtube: false, songs: [local] }));
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const sidecar = (file: string) => file.replace(/\.wav$/, ".json");
  try {
    // 快取鍵在排隊前算好。排隊、下載、轉檔都在常駐程序啟動之前，這段期間腳本換了版本。
    const queued = await renderer["cachePath"](local);
    const pcm = await renderer.render(local, signal, stage => {
      if (stage.startsWith("①")) writeFileSync(path.join(scripts, "voice_range.py"), "CEIL = 784.");
    });
    assert.equal(pcm.length, 3840);
    const actual = await renderer["cachePath"](local);
    assert.notEqual(actual, queued);
    // 舊鍵下不能有新程式的成品，否則腳本改回去後會被當成舊版命中。
    for (const file of [queued, sidecar(queued), queued + ".rms"]) await assert.rejects(stat(file), { code: "ENOENT" });
    assert.equal((await stat(actual)).size, 44 + 3840);
    assert.equal(JSON.parse(await readFile(sidecar(actual), "utf8")).title, local.title);
    const stages: string[] = [];
    assert.equal((await renderer.render(local, signal, stage => stages.push(stage))).length, 3840);
    assert.deepEqual(stages, ["讀取已轉唱的快取"]);
    // 腳本改回原內容並重新啟動後，原本的鍵仍然沒有成品。
    await rm(path.join(scripts, "voice_range.py"));
    const restarted = new GiantRvcRenderer(config, undefined, scripts);
    try {
      assert.equal(await restarted["cachePath"](local), queued);
    } finally { restarted.close(); }
    await assert.rejects(stat(queued), { code: "ENOENT" });
  } finally { renderer.close(); }
});

test("單次模式兩個階段之間腳本被改過時照常播放，但不進快取", { skip: ffmpegMissing }, async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  const songs = ["a", "b"].map(name => ({ title: "本機歌 " + name, file: path.join(dir, name + ".wav") }));
  for (const [index, local] of songs.entries()) await writeFile(local.file, mixWav(19200 + index * 4));
  await writeFile(config, JSON.stringify({ ...settings, giantPython: process.execPath, rvcPython: process.execPath,
    residentBatch: false, youtube: false, songs }));
  // 以 Node 冒充單次腳本：分軌階段依旗標改一支模組，換聲階段留下混音。
  await writeFile(path.join(scripts, "giant_rvc.py"), `const fs = require("node:fs"), path = require("node:path");
if (fs.existsSync(path.join(__dirname, "..", "edit"))) fs.appendFileSync(path.join(__dirname, "voice_range.py"), "#");
`);
  await writeFile(path.join(scripts, "guided_rvc.py"), `require("node:fs").writeFileSync(
  require("node:path").join(process.argv[4], "mix.wav"), Buffer.from("${mixWav(3840).toString("base64")}", "base64"));
`);
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const cached = async () => (await readdir(path.join(dir, "cache"))).filter(name => !name.startsWith("covers")).sort();
  try {
    const [first, second] = songs as [typeof songs[0], typeof songs[0]];
    assert.equal((await renderer.render(first, signal)).length, 3840);
    const kept = path.basename(await renderer["cachePath"](first));
    assert.deepEqual(await cached(), [kept]);
    // 兩個階段各開新行程、各讀一次腳本。途中被改過，成品可能是新舊混合，不對應任何一個鍵。
    await writeFile(path.join(dir, "edit"), "");
    assert.equal((await renderer.render(second, signal)).length, 3840);
    assert.deepEqual(await cached(), [kept]);
    // 腳本不再變動後，同一首歌重新轉唱並進快取。
    await rm(path.join(dir, "edit"));
    assert.equal((await renderer.render(second, signal)).length, 3840);
    assert.deepEqual(await cached(), [kept, path.basename(await renderer["cachePath"](second))].sort());
  } finally { renderer.close(); }
});

test("拒絕型別或範圍不對的 targetLufs，目標響度不同時分開快取", async t => {
  const { dir, settings, scripts } = await fixture(t);
  // 設定另存一份，原設定檔在這裡充當模型檔，大小與修改時間不能變。
  const config = path.join(dir, "mode.json");
  const text = JSON.stringify(settings);
  // 高於 -14 的目標要靠 limiter 長時間壓住峰值才到得了，一樣拒絕。
  for (const bad of ['"-15"', "null", "true", "[-15]", "-30.1", "-13.9", "-12", "-8", "0", "15", "-1e999"]) {
    await writeFile(config, text.replace(/}$/, ',"targetLufs":' + bad + "}"));
    assert.throws(() => new GiantRvcRenderer(config), /targetLufs/, bad);
  }
  const select = async (targetLufs?: number) => {
    await writeFile(config, JSON.stringify({ ...settings, targetLufs }));
    const renderer = new GiantRvcRenderer(config, undefined, scripts);
    try {
      return await renderer["cachePath"](song);
    } finally { renderer.close(); }
  };
  const keys = [await select(), await select(-30), await select(-14.5), await select(-14)];
  assert.equal(new Set(keys).size, 4);
  assert.equal(await select(-14.5), keys[2]);
  assert.equal(await select(), keys[0]);
});

test("轉唱診斷補上歌曲資訊後留在快取檔旁，缺檔、格式不符或寫入失敗都只略過", async t => {
  const { dir, config, scripts } = await fixture(t);
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  const job = path.join(dir, "render-test");
  const output = path.join(dir, "cache", "0".repeat(64) + ".wav");
  const sidecar = path.join(dir, "cache", "0".repeat(64) + ".json");
  const report = path.join(job, "render.json");
  await mkdir(job);
  await mkdir(path.dirname(output));
  const save = (track: Parameters<GiantRvcRenderer["render"]>[0] = song) => renderer["saveDiagnostics"](job, output, track);
  const read = async () => JSON.parse(await readFile(sidecar, "utf8"));
  try {
    // Python 以 UTF-8 寫入；補上的欄位優先於診斷內容裡的同名欄位。
    const before = Date.now();
    await writeFile(report, JSON.stringify({ seconds: 12.5, register: { k0: 1, switches: 0 }, title: "診斷內的標題" }));
    await save();
    const { createdAt, ...saved } = await read();
    assert.deepEqual(saved, { seconds: 12.5, register: { k0: 1, switches: 0 }, title: song.title,
      videoId: song.videoId, version: "giant-rvc-c-v3" });
    assert.ok(Date.parse(createdAt) >= before && Date.parse(createdAt) <= Date.now());
    await save({ title: "本機歌", file: path.join(dir, "local.wav") });
    const { createdAt: _, ...local } = await read();
    assert.deepEqual(local, { seconds: 12.5, register: { k0: 1, switches: 0 }, title: "本機歌", version: "giant-rvc-c-v3" });
    // 上一次的診斷對不上新的音檔，寧可沒有。
    for (const bad of ["[1]", "null", '"text"', "{"]) {
      await save();
      await writeFile(report, bad);
      await save();
      await assert.rejects(stat(sidecar), { code: "ENOENT" }, bad);
    }
    await save();
    await rm(report);
    await save();
    await assert.rejects(stat(sidecar), { code: "ENOENT" });
    await writeFile(report, "{}");
    await mkdir(sidecar);
    await save();
    assert.ok((await stat(sidecar)).isDirectory());
  } finally { renderer.close(); }
});

test("整首轉唱完成後診斷檔與混音一起進快取，進度文字不再只說升八度", { skip: ffmpegMissing }, async t => {
  const { dir, config, settings, scripts } = await fixture(t);
  const local = { title: "本機歌", file: path.join(dir, "local.wav") };
  await writeFile(local.file, mixWav(19200));
  await writeFile(config, JSON.stringify({ ...settings, rvcPython: process.execPath, youtube: false, songs: [local] }));
  const renderer = new GiantRvcRenderer(config, undefined, scripts);
  try {
    const output = await renderer["cachePath"](local);
    const pcm = await renderer.render(local, signal);
    assert.equal(pcm.length, 3840);
    const saved = JSON.parse(await readFile(output.replace(/\.wav$/, ".json"), "utf8"));
    assert.deepEqual({ ...saved, createdAt: undefined }, { seconds: 0.02, register: { k0: 1 }, title: local.title,
      createdAt: undefined, version: "giant-rvc-c-v3" });
    const stages: string[] = [];
    assert.equal((await renderer.render(local, signal, stage => stages.push(stage))).length, 3840);
    assert.deepEqual(stages, ["讀取已轉唱的快取"]);
  } finally { renderer.close(); }
  assert.match(workerProgress("DFY:octave")!, /依聲線音域調整八度/);
  assert.doesNotMatch(workerProgress("DFY:octave")!, /低音樂句/);
});

test("已確認的同一首歌只開一次下載，失敗後不會重複送出", async t => {
  const { config } = await fixture(t);
  let downloads = 0;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const renderer = new GiantRvcRenderer(config, async args => {
    assert.ok(args.includes("-o"));
    downloads++;
    started.resolve();
    await finish.promise;
    throw new SongError("verification");
  });
  const first = renderer.render(song, signal);
  await started.promise;
  const joined = Promise.withResolvers<void>();
  const second = renderer.render(song, signal, () => joined.resolve());
  await joined.promise;
  finish.resolve();
  await Promise.all([first, second].map(p => assert.rejects(p, { kind: "verification" })));
  await assert.rejects(renderer.render(song, signal), { kind: "cooldown" });
  assert.equal(downloads, 1);
  renderer.close();
});

test("合併工作會把最新進度給後加入者，最後一位取消才中止", async () => {
  const jobs = new SongJobs<string>();
  const first = new AbortController();
  const second = new AbortController();
  let stopped = false;
  const a = jobs.join("track", first.signal, async (shared, progress) => {
    progress("轉唱", 42);
    await new Promise<void>(resolve => shared.addEventListener("abort", () => { stopped = true; resolve(); }));
    return "";
  });
  await setImmediate();
  const reports: unknown[] = [];
  const b = jobs.join("track", second.signal, async () => assert.fail(), (...args) => reports.push(args));
  assert.deepEqual(reports, [["轉唱", 42]]);
  first.abort();
  await assert.rejects(a, { name: "AbortError" });
  assert.equal(stopped, false);
  second.abort();
  await assert.rejects(b, { name: "AbortError" });
  assert.equal(stopped, true);
  assert.equal(await jobs.join("track", signal, async () => "again"), "again");
});

test("等待下載時取消會立刻結束，不會發送第二次請求", async t => {
  const { db } = await fixture(t);
  const controller = new AbortController();
  const requests = new SongYouTube(db);
  let calls = 0;
  const download = async () => { calls++; };
  await requests.request("download", signal, download);
  const waiting = requests.request("download", controller.signal, download, stage => {
    assert.match(stage, /等待下載間隔/);
    controller.abort();
  });
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(calls, 1);
  requests.close();
});

test("影片查詢過期後才向外更新；再次觸發驗證時仍能使用有效查詢", async t => {
  const { db, config } = await fixture(t);
  const past = new SongYouTube(db, () => Date.now() - 25 * hour);
  past.remember({ ...song, title: "過期歌名" });
  past.close();
  let count = 0;
  const renderer = new GiantRvcRenderer(config, async () => {
    if (++count > 1) throw new SongError("verification");
    return hit;
  });
  const results = await Promise.all([renderer.find(url, signal), renderer.find(link, signal)]);
  assert.deepEqual(results, [song, song]);
  assert.equal(count, 1);
  await assert.rejects(renderer.find("另一首", signal), { kind: "verification" });
  assert.deepEqual(await renderer.find(url, signal), song);
  await assert.rejects(renderer.find("再一首", signal), { kind: "cooldown" });
  assert.equal(count, 2);
  renderer.close();
});

test("傳輸中斷重試成功即停止，403、格式錯誤和被拒絕的下載都不重試", async t => {
  const { db } = await fixture(t);
  let now = Date.now();
  const requests = new SongYouTube(db, () => now, async ms => { now += ms; }, () => 0);
  try {
    const start = now;
    const times: number[] = [];
    const result = await requests.request("download", signal, async () => {
      times.push(now - start);
      if (times.length === 1) throw processFailure("yt-dlp", {}, "IncompleteRead(1024 bytes read, 512 more expected)");
      return "ok";
    });
    assert.equal(result, "ok");
    assert.deepEqual(times, [0, 10000]);
    for (const [message, kind] of [
      ["ERROR: unable to download video data: HTTP Error 403: Forbidden", "denied"],
      ["ERROR: Requested format is not available", "format"],
      ["ERROR: No space left on device", "storage"],
      ["ERROR: The downloaded file is empty", "noOutput"],
      ["ERROR: HTTP connection interrupted", "interrupted"],
      ["unrecognized failure", "youtube"],
    ]) {
      let calls = 0;
      await assert.rejects(requests.request("download", signal, async () => {
        calls++;
        throw processFailure("yt-dlp", {}, message + " PRIVATE_DATA");
      }), { kind });
      assert.equal(calls, kind === "interrupted" ? 4 : 1);
    }
    assert.equal(processFailure("yt-dlp", {}, "HTTP Error 403: Sign in to confirm you’re not a bot").kind, "verification");
    assert.equal(processFailure("yt-dlp", {}, "HTTP Error 403, HTTP Error 429").kind, "limited");
  } finally {
    requests.close();
  }
});

test("下載器正常退出但跳過或留下空檔時，辨識容量、篩選和未產生音訊", async t => {
  for (const [output, kind] of [
    ["[download] File is larger than max-filesize (90000000 > 83886080). Aborting.", "tooLarge"],
    ["[download] Song does not pass filter (!is_live), skipping ..", "filtered"],
    ["", "noOutput"],
  ]) {
    const { config } = await fixture(t);
    const renderer = new GiantRvcRenderer(config, async args => {
      assert.equal(args[args.indexOf("--match-filter") + 1], "!is_live");
      if (!output) await writeFile(args[args.indexOf("-o") + 1]!, "");
      return output + " PRIVATE_DATA";
    });
    try {
      await assert.rejects(renderer.render(song, signal), error => {
        assert.ok(error instanceof SongError);
        assert.equal(error.kind, kind);
        assert.doesNotMatch(songMessage(error)!, /PRIVATE_DATA/);
        return true;
      });
    } finally {
      renderer.close();
    }
  }
});

test("本機只保留最近二十筆失敗分類，不留下載器輸出或搜尋內容", async t => {
  const { db } = await fixture(t);
  const requests = new SongYouTube(db);
  for (let i = 0; i < 22; i++) {
    await assert.rejects(requests.request("lookup", signal, async () => {
      throw processFailure("yt-dlp", {}, "HTTP Error 403: Forbidden PRIVATE_DATA");
    }), { kind: "denied" });
  }
  requests.close();
  const inspect = new DatabaseSync(db, { readOnly: true });
  try {
    const entries = inspect.prepare("SELECT * FROM failures").all();
    assert.equal(entries.length, 20);
    for (const entry of entries) {
      assert.equal(typeof entry.at, "number");
      assert.deepEqual({ ...entry }, { at: entry.at, phase: "lookup", kind: "denied", attempt: 1 });
    }
  } finally {
    inspect.close();
  }
});

test("下載三輪退避各抽一次隨機秒數，顯示實際期限，第四次成功後不再重試", async t => {
  for (const [samples, expected] of [
    [[0, 0, 0], [10, 30, 60]],
    [[0.5, 0.5, 0.5], [11, 33, 66]],
    [[0.999, 0.999, 0.999], [12, 36, 72]],
    [[0.9, 0, 0.5], [12, 30, 66]],
  ] as const) {
    let now = Date.now();
    let draws = 0, calls = 0;
    const waits: number[] = [];
    const deadlines: number[] = [];
    const requests = new SongYouTube(":memory:", () => now, async ms => {
      waits.push(ms / 1000);
      now += ms;
    }, () => samples[draws++]!);
    t.after(() => requests.close());
    const result = await requests.request("download", signal, async () => {
      calls++;
      if (calls <= 3) throw new SongError("timeout");
      return "ready";
    }, (stage, eta, retryAt) => {
      if (retryAt === undefined) return;
      assert.equal(eta, undefined);
      deadlines.push((retryAt - now) / 1000);
      assert.ok(stage.includes("重試 " + deadlines.length + "/3"));
    });
    assert.equal(result, "ready");
    assert.equal(calls, 4);
    assert.equal(draws, 3);
    assert.deepEqual(waits, expected);
    assert.deepEqual(deadlines, expected);
  }
});

test("下載重試中途遇到驗證、限流或 403，立即停止後續重試", async t => {
  for (const kind of ["verification", "limited", "denied"] as const) {
    let now = Date.now(), calls = 0, draws = 0;
    const requests = new SongYouTube(":memory:", () => now, async ms => { now += ms; }, () => { draws++; return 0.5; });
    t.after(() => requests.close());
    await assert.rejects(requests.request("download", signal, async () => {
      throw new SongError(++calls === 1 ? "network" : kind);
    }), { kind });
    assert.equal(calls, 2);
    assert.equal(draws, 1);
    const next = requests.request("lookup", signal, async () => "ok");
    if (kind === "denied") assert.equal(await next, "ok");
    else await assert.rejects(next, { kind: "cooldown" });
  }
});

test("下載原曲時順便留下影片資訊，字幕請求失敗不影響音訊與轉唱", { skip: ffmpegMissing }, async t => {
  const { config, db, settings, scripts } = await fixture(t);
  await writeFile(config, JSON.stringify({ ...settings, rvcPython: process.execPath, lyrics: true }));
  const calls: string[][] = [];
  const renderer = new GiantRvcRenderer(config, async args => {
    calls.push(args);
    if (args.includes("--load-info-json")) {
      const info = JSON.parse(await readFile(args[args.indexOf("--load-info-json") + 1]!, "utf8"));
      // 留著網址的話，yt-dlp 失敗時會自己重新解析影片。
      assert.equal("webpage_url" in info || "original_url" in info, false);
      throw new SongError("limited");
    }
    const output = args[args.indexOf("-o") + 1]!;
    await writeFile(output, mixWav(19200));
    await writeFile(output + ".info.json", JSON.stringify({
      language: "zh", subtitles: { "zh-TW": [{ ext: "vtt" }] }, webpage_url: url, original_url: url,
    }));
    return "";
  }, scripts, undefined, async () => Response.json([]));
  try {
    assert.equal((await renderer.render(song, signal)).length, 3840);
    await renderer["lyricsTail"];
    await Promise.all(renderer["lyricsJobs"].values());
    assert.equal(calls.length, 2, "一次下載、一次字幕，沒有另外解析影片");
    assert.ok(calls[0]!.includes("--write-info-json") && !calls[0]!.includes("--write-subs"));
    assert.equal(calls[1]![calls[1]!.indexOf("--sub-langs") + 1], "zh-TW");
    const requests = new SongYouTube(db);
    assert.equal(requests.cooling(), true, "字幕遇到限流一樣進入共用冷卻");
    requests.close();
  } finally { renderer.close(); }
});
