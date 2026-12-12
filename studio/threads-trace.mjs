import { SpanType } from "@mastra/core/observability";

// Reader 回傳的是完成後的相對耗時。Mastra 的 end() 使用當下時間，在匯出時還原實際結束點。
export function timingSpan(span) {
  return span.type === SpanType.GENERIC && /^threads\.[a-z-]+$/.test(span.name);
}

export function formatTiming(span) {
  if (!timingSpan(span) || !span.endTime) return span;
  const ms = span.output?.ms;
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 120000) return span;
  return { ...span, endTime: new Date(span.startTime.getTime() + ms), output: { ms } };
}

export async function tracePrefetch(parent, run) {
  const entries = [];
  const origin = Date.now();
  try {
    return await run(entries);
  } finally {
    if (parent) {
      const reader = entries.find(e => e.stage === "reader-http");
      const emit = (base, entry) => base.createChildSpan({
        type: SpanType.GENERIC, name: "threads." + entry.stage,
        startTime: new Date(origin + entry.offset),
      });
      const http = reader && emit(parent, reader);
      const fallback = entries.find(e => e.stage === "fallback");
      const full = fallback && emit(http ?? parent, fallback);
      for (const entry of entries) {
        if (entry === reader || entry === fallback) continue;
        const external = ["image-vision", "vision", "share-redirect", "post-cache", "vision-cache", "share-cache", "coalesced"].includes(entry.stage);
        const base = external ? parent : full && entry.offset >= fallback.offset ? full : http ?? parent;
        emit(base, entry).end({ output: { ms: entry.ms } });
      }
      if (full) full.end({ output: { ms: fallback.ms } });
      if (http) http.end({ output: { ms: reader.ms } });
    }
  }
}
