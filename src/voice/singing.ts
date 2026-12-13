import type { Song, SongRenderer } from "./song-renderer.js";
import type { SongProgress } from "./song-eta.js";

interface Speaker {
  userId: string;
  channelId: string;
}

type Pending = Speaker & { expires: number; song?: Song };
type Action = { kind: "ask" | "cancel" } | { kind: "find"; title: string } | { kind: "sing"; song: Song };
const yes = /^(?:好[啊的呀]?|[對对][啊的]?|沒錯|没错|確認|确认|是的?|就是[這这]首|[開开]始唱|唱吧|我要[聽听]|可以)$/u;
const stop = /^(?:取消(?:[點点]歌)?|先停|停止|停一下|停止唱歌|停唱|[別别]唱了|不要唱了|停)$/u;
const reject = /^(?:不要了?|不[對对]|不是(?:[這这]首)?|算了|不用了?)$/u;
const request = /^(?:(?:我想|我要|想)[聽听]你|你?(?:能不能|可不可以|可以|能)|[請请]你?|[幫帮]我|麻[煩烦]你)?(?:[點点]歌|唱(?:一?首(?:歌)?|一下|歌)?)(.*)$/u;

function trim(text: string): string {
  return text.replace(/^[\s，,。.!！?？、：:「『《]+|[\s，,。.!！?？、：:」』》]+$/gu, "");
}

/** 每個伺服器獨立。只接受點歌者本人在同一頻道的確認。 */
export class SingingSession {
  private pending?: Pending;

  constructor(
    private readonly renderer: SongRenderer,
    private readonly wakeWords: readonly string[],
    private readonly now: () => number,
  ) {}

  clear(): void {
    this.pending = undefined;
  }

  private clean(input: string): string {
    let text = trim(input.normalize("NFKC"));
    for (const word of [...this.wakeWords, "大肥魚", "大肥鱼", "肥魚"].sort((a, b) => b.length - a.length)) {
      if (text.toLowerCase().startsWith(word.toLowerCase())) {
        text = trim(text.slice(word.length));
        break;
      }
    }
    return text;
  }

  private waiting(speaker: Speaker): Pending | undefined {
    if (this.pending && this.now() >= this.pending.expires) this.clear();
    if (this.pending?.channelId === speaker.channelId && this.pending.userId === speaker.userId) return this.pending;
  }

  isFollowup(speaker: Speaker, input: string): boolean {
    const pending = this.waiting(speaker);
    const text = this.clean(input);
    return !!pending && !!text && (!pending.song || yes.test(text) || stop.test(text) || reject.test(text));
  }

  isStop(input: string): boolean {
    return stop.test(this.clean(input));
  }

  action(speaker: Speaker, input: string): Action | undefined {
    const text = this.clean(input);
    const pending = this.waiting(speaker);
    if (pending) {
      this.clear();
      if (stop.test(text) || reject.test(text)) return { kind: "cancel" };
      if (pending.song && yes.test(text)) return { kind: "sing", song: pending.song };
    }
    const localTitle = trim(text.replace(/^(?:我想|我要|想)[聽听]/u, ""));
    if (this.renderer.local(localTitle)) return { kind: "find", title: localTitle };
    const match = request.exec(text);
    if (!match && !(pending && !pending.song)) return;
    if (match && /^唱歌(?:的|時|时|怎|有|會|会|好聽|好听)/u.test(text)) return;
    const title = match ? trim((match[1] ?? "").replace(/(?:(?:好|可以)?[嗎吗]|[給给]我[聽听]|吧)$/u, "")) : text;
    if (!title || title.length > 100 || /^(?:給我聽|你會唱什麼|什麼歌|首歌)$/u.test(title)) return { kind: "ask" };
    return { kind: "find", title };
  }

  async perform(
    action: Action, speaker: Speaker, signal: AbortSignal,
    say: (text: string, taggedText?: string) => Promise<boolean>,
    play: (title: string, pcm: Buffer) => Promise<void>,
    progress?: SongProgress,
  ): Promise<void> {
    if (action.kind === "cancel") {
      await say("好，這次先不唱。");
      return;
    }
    if (action.kind === "sing") {
      if (!await say("好，我來準備這首歌。") || signal.aborted) return;
      const pcm = await this.renderer.render(action.song, signal, progress);
      if (!signal.aborted) await play(action.song.title, pcm);
      return;
    }
    const song = action.kind === "find" ? await this.renderer.find(action.title, signal) : undefined;
    if (signal.aborted) return;
    if (action.kind === "find" && !song) {
      await say("我沒找到這首，請再點一次歌，加上歌手名字試試。");
      return;
    }
    const prompt = song ? "你要聽的是《" + song.title + "》嗎？" : "想聽哪一首？告訴我歌名。";
    const lang = song && "language" in song ? song.language : undefined;
    const tagged = song && (lang === "ja" || lang === "en")
      ? "你要聽的是《[" + lang + "]" + song.title + "[/" + lang + "]》嗎？" : prompt;
    if (await say(prompt, tagged) && !signal.aborted) {
      this.pending = { userId: speaker.userId, channelId: speaker.channelId, expires: this.now() + 90000, song };
    }
  }
}
