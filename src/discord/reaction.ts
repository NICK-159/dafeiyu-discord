import { isValidReactionEmoji } from "./liveness.js";
import type { StartReaction } from "../core/turn-runner.js";

const reasons = new Map<number, string>([
  [50013, "missing_permissions"], [50001, "missing_access"],
  [10008, "unknown_message"], [10014, "unknown_emoji"],
  [30010, "reaction_limit"], [429, "rate_limited"],
]);

export async function deliverReaction(
  message: { react(emoji: string): Promise<unknown> },
  emoji: string, enabled: boolean, text: string, start?: StartReaction, budgetMs = 1200,
  resolve?: (name: string) => { id: string; animated: boolean | null } | undefined,
): Promise<string> {
  const started = performance.now();
  const unicode = isValidReactionEmoji(emoji);
  const custom = !unicode && /^[a-zA-Z0-9_]{2,32}$/.test(emoji) ? resolve?.(emoji) : undefined;
  const end = start?.(unicode ? emoji : ":" + emoji + ":");
  const ms = () => Math.round(performance.now() - started);
  if (!enabled) {
    end?.({ status: "skipped", reason: "disabled", fallback: false, ms: ms() });
    return text;
  }

  if (!unicode && !custom) {
    end?.({ status: "skipped", reason: "unavailable", fallback: false, ms: ms() });
    return text;
  }
  const inline = custom ? "<" + (custom.animated ? "a" : "") + ":" + emoji + ":" + custom.id + ">" : emoji;
  // SDK 仍可能在限流佇列中送出反應。結果不確定時不重送，也不加第二個表情。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      message.react(custom ? emoji + ":" + custom.id : emoji).then(() => "success" as const),
      new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), budgetMs); }),
    ]);
    end?.({ status, fallback: false, ms: ms() });
  } catch (error) {
    const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
    const known = typeof code === "number" ? reasons.get(code) : undefined;
    const rejected = !!known || (typeof status === "number" && status >= 400 && status < 500 && status !== 408);
    const fallback = rejected && (!custom || code !== 10014) && !text.replaceAll("\uFE0F", "").includes(inline.replaceAll("\uFE0F", ""));
    end?.({
      status: "failed", reason: known ?? (status === 429 ? "rate_limited" : rejected ? "rejected" : "unconfirmed"),
      ...(known && typeof code === "number" ? { code } : {}), fallback, ms: ms(),
    });
    if (fallback) return text === "……" ? inline : text + " " + inline;
  } finally {
    clearTimeout(timer);
  }
  return text;
}
