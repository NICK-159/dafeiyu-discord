import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { SongError, processFailure, songMessage } from "../src/voice/song-error.js";
import { SongYouTube } from "../src/voice/song-youtube.js";
import { SongEstimate, SongTimings } from "../src/voice/song-eta.js";
import { SongJobs } from "../src/voice/song-jobs.js";
import { GiantRvcRenderer, songWorkerScripts } from "../src/voice/song-renderer.js";

const signal = new AbortController().signal;
const minute = 60000;
const hour = 60 * minute;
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
  const settings = {
    giantPython: dir, giantYaml: config, giantWeights: config, giantImports: [], rvcPython: dir,
    rvcRoot: dir, rvcIndex: config, songs: [], youtube: true,
  };
  await writeFile(config, JSON.stringify(settings));
  return { dir, config, db, models, settings };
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
  const { config, dir, db, models, settings } = await fixture(t);
  const cache = new SongYouTube(db);
  await assert.rejects(cache.request("lookup", signal, async () => { throw new SongError("verification"); }));
  cache.close();
  const hashes = ["giant-rvc-c-v1", "giant-rvc-c-v2"].map(version =>
    createHash("sha256").update(version).update(song.videoId).update("batch2").update("low-octave-v1"));
  for (const file of [path.resolve("scripts/singing/giant_rvc.py"), config, config, config, ...models]) {
    const info = await stat(file);
    for (const hash of hashes) hash.update(JSON.stringify([file, info.size, info.mtimeMs]));
  }
  const [oldOutput, output] = hashes.map(hash => path.join(dir, "cache", hash.digest("hex") + ".wav"));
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
  const alternate = path.join(dir, "mode.json");
  const offline = async () => assert.fail("不能連網");
  await writeFile(oldOutput, wav);
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: false }));
  const stale = new GiantRvcRenderer(alternate, offline);
  try {
    await assert.rejects(stale.render(song, signal), { kind: "cooldown" });
  } finally { stale.close(); }
  // 保持模型檔的路徑、大小及修改時間相同，只有校音選項不同。
  await writeFile(output, wav);
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: true }));
  for (const file of [config, alternate]) {
    const guided = new GiantRvcRenderer(file, offline);
    try {
      await assert.rejects(guided.find(url, signal), { kind: "cooldown" });
      await assert.rejects(guided.render(song, signal), { kind: "cooldown" });
    } finally { guided.close(); }
  }
  await writeFile(alternate, JSON.stringify({ ...settings, guideLeadPitch: false }));
  const renderer = new GiantRvcRenderer(alternate, offline);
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
  const { dir, config, settings } = await fixture(t);
  await writeFile(path.join(dir, "A.ckpt"), "fixture");
  await writeFile(path.join(dir, "A.yaml"), "fixture");
  await writeFile(config, JSON.stringify({ ...settings, secondLeadDir: dir }));
  const renderer = new GiantRvcRenderer(config);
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
