import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderActivityHtml } from "../src/activity/activity-page.js";
import { avatarScript, lyricReel, lyricTrackOffset, lyricView } from "../src/activity/avatar-runtime.js";
import { demoSong } from "../src/live2d/performance.js";

const lines = [{ t: 1000, text: "第一句" }, { t: 4000, text: "第二句" }, { t: 30000, text: "第三句" }];
const at = (ms: number, fade?: number) => lyricView(lines, ms, fade);

test("歌詞：開頭預告、句間淡出淡入", () => {
  assert.deepEqual(at(-5000), { now: "", next: "", nowAlpha: 0, nextAlpha: 0 });
  assert.equal(at(500).next, "第一句");
  assert.deepEqual(at(2000), { now: "第一句", next: "第二句", nowAlpha: 1, nextAlpha: 1 });
  assert.equal(at(1100).nowAlpha, 0.5);
  assert.equal(at(3900).nowAlpha, 0.5);
  assert.equal(at(4000).now, "第二句");
  assert.equal(at(4000).nowAlpha, 0);
  assert.equal(at(1000, 0).nowAlpha, 1, "減少動態時直接切換");
});

test("歌詞：長間奏淡出、下一句前再出現，最後一句之後清掉", () => {
  assert.equal(at(5000).next, "", "空檔前不預告很久以後的句子");
  assert.equal(at(8900).nowAlpha, 0.5);
  assert.deepEqual(at(15000), { now: "", next: "", nowAlpha: 0, nextAlpha: 0 });
  assert.deepEqual(at(29000), { now: "", next: "第三句", nowAlpha: 0, nextAlpha: 1 });
  assert.equal(at(30500).now, "第三句");
  assert.equal(at(60000).now + at(60000).next, "");
  assert.equal(lyricView([], 100).now, "");
});

test("歌詞：空行代表前一句結束", () => {
  const marked = [{ t: 0, text: "唱完" }, { t: 2000, text: "" }, { t: 3000, text: "再唱" }];
  assert.equal(lyricView(marked, 1000).next, "");
  assert.equal(lyricView(marked, 2500).now, "");
  assert.equal(lyricView(marked, 2500).next, "再唱");
});

test("歌詞：相鄰幀的透明度不跳動，示範歌詞每句都顯示得到", () => {
  const { lyrics, durationMs } = demoSong();
  const seen = new Set<string>();
  let last = lyricView(lyrics, 0);
  for (let ms = 0; ms < durationMs; ms += 16) {
    const view = lyricView(lyrics, ms);
    seen.add(view.now);
    // 換字的那一刻兩邊都接近透明，才不會閃
    if (view.now !== last.now) assert.ok(view.nowAlpha < 0.1 && last.nowAlpha < 0.1, "換句閃爍 " + ms);
    else assert.ok(Math.abs(view.nowAlpha - last.nowAlpha) < 0.1);
    last = view;
  }
  for (const line of lyrics) assert.ok(seen.has(line.text), line.text);
});

test("多行歌詞滾動軌：略過空行並追蹤當前句與下一句索引", () => {
  const marked = [{ t: 1000, text: "第一句" }, { t: 3000, text: "" }, { t: 5000, text: "第二句" }, { t: 9000, text: "第三句" }];
  assert.deepEqual(lyricReel(marked, 0).texts, ["第一句", "第二句", "第三句"]);
  assert.equal(lyricReel(marked, 0).singing, false);
  assert.equal(lyricReel(marked, 0).nextIdx, 0);
  assert.equal(lyricReel(marked, 2000).active, 0);
  assert.equal(lyricReel(marked, 2000).singing, true);
  assert.equal(lyricReel(marked, 5500).active, 1);
  assert.equal(lyricReel(marked, 9500).active, 2);
  assert.equal(runInNewContext(avatarScript() + "\nlyricReel([{t:0,text:'a'},{t:1000,text:'b'}], 1500).active"), 1);
});

test("歌詞：函式可嵌入頁面，且只以 textContent 寫入", () => {
  assert.equal(runInNewContext(avatarScript() + "\nlyricView([{t:0,text:'a'}], 500).now"), "a");
  const html = renderActivityHtml({ clientId: "1", fadeMs: 4000, hasOfficialSdkVendor: false,
    hasLive2dVendor: true, hasModel: true, allowDevPreview: true });
  for (const [, body] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(body!));
  const render = html.slice(html.indexOf("function renderLyrics"), html.indexOf("function computeBlinkValue"));
  assert.ok(render.includes("textContent") && !render.includes("innerHTML"));
});

test("滾動軌：聚焦列頂端固定在指定位置", () => {
  assert.equal(lyricTrackOffset(34, 0), 34);
  assert.equal(lyricTrackOffset(34, 34), 0);
  assert.equal(lyricTrackOffset(34, 136), -102);
  assert.equal(runInNewContext(avatarScript() + "\nlyricTrackOffset(28, 0)"), 28);
});

test("滾動軌：上方列不等高時聚焦句位置不變，尚未開唱到第一句不動，resize 重新量測", () => {
  const html = renderActivityHtml({ clientId: "1", fadeMs: 4000, hasOfficialSdkVendor: false,
    hasLive2dVendor: true, hasModel: true, allowDevPreview: true });
  const code = html.slice(html.indexOf("const lyricMotion"), html.indexOf("function computeBlinkValue"));
  type Row = { className: string; readonly offsetTop: number };
  const win = { innerWidth: 1280, onResize: () => {},
    addEventListener(type: string, fn: () => void) { if (type === "resize") this.onResize = fn; } };
  let wrapped = 68; // 非當前列換行後的高度；偶數索引的列換行
  const track = { children: [] as Row[], style: { transform: "", transition: "" },
    set textContent(_: string) { this.children.length = 0; },
    appendChild(row: { className: string }) {
      const index = this.children.length;
      const height = (i: number) => this.children[i]!.className.includes("is-now") ? 44 : i % 2 ? 34 : wrapped;
      Object.defineProperty(row, "offsetTop", { get: () => {
        let top = 0;
        for (let i = 0; i < index; i++) top += height(i);
        return top;
      } });
      this.children.push(row as Row);
    } };
  const context = {
    window: win,
    document: { createElement: () => ({ className: "", textContent: "" }) },
    els: { lyrics: { hidden: true }, subtitleDock: { classList: { toggle() {} } }, lyricTrack: track },
    stageState: { singing: true, lyricsOff: false, lipSync: { lyrics: lines }, lipSyncLocalStart: 0 },
  };
  const render = runInNewContext(avatarScript() + "\n" + code + "\nrenderLyrics", context) as (ms: number) => void;
  const topOf = (index: number) => track.children[index]!.offsetTop + Number(/-?[\d.]+/.exec(track.style.transform)![0]);
  render(0);
  assert.equal(topOf(0), 34);
  assert.equal(track.children[0]!.className, "lyric-row is-next");
  const before = track.style.transform;
  render(1500);
  assert.equal(track.style.transform, before);
  assert.equal(track.children[0]!.className, "lyric-row is-now");
  render(4500);
  assert.equal(topOf(1), 34);
  render(31000);
  assert.equal(topOf(2), 34);
  assert.equal(track.style.transition, "");

  wrapped = 100;
  win.innerWidth = 800;
  win.onResize();
  render(31000);
  assert.equal(topOf(2), 28);
  assert.equal(track.style.transition, "none", "resize 重排不滑動");
});
