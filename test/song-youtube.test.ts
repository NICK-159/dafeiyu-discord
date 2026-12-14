import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { SongError, processFailure, songMessage } from "../src/voice/song-error.js";
import { SongYouTube } from "../src/voice/song-youtube.js";
import { SongJobs } from "../src/voice/song-jobs.js";
import { GiantRvcRenderer } from "../src/voice/song-renderer.js";

const signal = new AbortController().signal;
const hour = 3600000;
const song = { title: "測試歌曲", videoId: "UsjsYMo3O1Q" };
const url = "https://www.youtube.com/watch?v=" + song.videoId + "&list=RD";
const link = "https://youtu.be/" + song.videoId;
const hit = JSON.stringify({ id: song.videoId, title: song.title, duration: 30 });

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
  await writeFile(config, JSON.stringify({
    giantPython: dir, giantYaml: config, giantWeights: config, giantImports: [], rvcPython: dir,
    rvcRoot: dir, rvcIndex: config, songs: [], youtube: true,
  }));
  return { dir, config, db, models };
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
  for (const hours of [1, 2, 4, 8, 8]) {
    const resumeAt = now + hours * hour;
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
  assert.equal(calls, 5);
  now += 24 * hour;
  await assert.rejects(requests.request("download", signal, async () => { throw new SongError("limited"); }),
    { kind: "limited", resumeAt: now + hour });
  requests.close();
  assert.match(songMessage(new SongError("cooldown", Date.now() + hour))!, /60 分鐘/);
});

test("下載工作不重疊，上一份結束後間隔十秒，網路錯誤只重試一次", async t => {
  const { db } = await fixture(t);
  let now = Date.now();
  const start = now;
  const requests = new SongYouTube(db, () => now, async ms => { now += ms; });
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
  assert.deepEqual(calls, [0, 12000, 24000]);
  const times: number[] = [];
  await requests.request("lookup", signal, async () => {
    times.push(now - start);
    if (times.length === 1) throw new SongError("timeout");
  });
  assert.deepEqual(times, [26000, 36000]);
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

test("缺少中繼資料的舊轉唱檔依原雜湊離線命中，冷卻時也可確認和播放", async t => {
  const { config, dir, db, models } = await fixture(t);
  const cache = new SongYouTube(db);
  await assert.rejects(cache.request("lookup", signal, async () => { throw new SongError("verification"); }));
  cache.close();
  const hash = createHash("sha256").update("giant-rvc-c-v1").update(song.videoId).update("batch2").update("low-octave-v1");
  for (const file of [path.resolve("scripts/singing/giant_rvc.py"), config, config, config, ...models]) {
    const info = await stat(file);
    hash.update(JSON.stringify([file, info.size, info.mtimeMs]));
  }
  const output = path.join(dir, "cache", hash.digest("hex") + ".wav");
  await mkdir(path.dirname(output));
  const wav = Buffer.alloc(44 + 192000);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(192000, 40);
  await writeFile(output, wav);
  const renderer = new GiantRvcRenderer(config, async () => assert.fail("不能連網"));
  const selected = await renderer.find(url, signal);
  assert.ok(selected && "videoId" in selected);
  assert.equal(selected.videoId, song.videoId);
  assert.match(selected.title, new RegExp(song.videoId));
  const pcm = await renderer.render(selected, signal);
  assert.equal(pcm.length, 192000);
  await writeFile(output, wav.subarray(0, 50));
  await assert.rejects(renderer.find(url, signal), { kind: "cooldown" });
  renderer.close();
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
