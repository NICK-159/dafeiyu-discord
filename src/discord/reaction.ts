import type { StartReaction } from "../core/turn-runner.js";

const reasons = new Map<number, string>([
  [50013, "missing_permissions"], [50001, "missing_access"],
  [10008, "unknown_message"], [10014, "unknown_emoji"],
  [30010, "reaction_limit"], [429, "rate_limited"],
]);

export async function deliverReaction(
  message: { react(emoji: string): Promise<unknown> },
  emoji: string, enabled: boolean, text: string, start?: StartReaction, budgetMs = 1200,
): Promise<string> {
  const started = performance.now();
  const end = start?.(emoji);
  const ms = () => Math.round(performance.now() - started);
  if (!enabled) {
    end?.({ status: "skipped", reason: "disabled", fallback: false, ms: ms() });
    return text;
  }

  // SDK 仍可能在限流佇列中送出反應。結果不確定時不重送，也不加第二個表情。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const status = await Promise.race([
      message.react(emoji).then(() => "success" as const),
      new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), budgetMs); }),
    ]);
    end?.({ status, fallback: false, ms: ms() });
  } catch (error) {
    const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
    const known = typeof code === "number" ? reasons.get(code) : undefined;
    const rejected = !!known || (typeof status === "number" && status >= 400 && status < 500 && status !== 408);
    const fallback = rejected && !text.replaceAll("\uFE0F", "").includes(emoji.replaceAll("\uFE0F", ""));
    end?.({
      status: "failed", reason: known ?? (status === 429 ? "rate_limited" : rejected ? "rejected" : "unconfirmed"),
      ...(known && typeof code === "number" ? { code } : {}), fallback, ms: ms(),
    });
    if (fallback) return text === "……" ? emoji : text + " " + emoji;
  } finally {
    clearTimeout(timer);
  }
  return text;
}
