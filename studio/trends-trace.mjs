import { SpanType } from "@mastra/core/observability";

export function trendSpan(span) {
  return span.type === SpanType.GENERIC && /^threads\.trends\.(refresh|match|chat|report|interests|shortlist|list|search|read|summarize|feed|vision|pick)$/.test(span.name);
}

// 背景工作不依附任何聊天回合。關閉內容追蹤時只記錄觸發方式與統計。
export function createTrendTracer(observability, clean) {
  function wrap(span) {
    if (!span) return;
    return {
      child(stage, input) {
        try {
          return wrap(span.createChildSpan({ type: SpanType.GENERIC, name: "threads.trends." + stage,
            input: clean && input ? clean(input) : undefined }));
        } catch { return undefined; }
      },
      end(stats, details) {
        try { span.end({ output: { ...stats, ...(clean && details ? clean(details) : {}) } }); }
        catch { /* 追蹤失敗不影響更新。 */ }
      },
    };
  }
  return startup => {
    try {
      return wrap(observability.getDefaultInstance()?.startSpan({
        type: SpanType.GENERIC, name: "threads.trends.refresh", input: { trigger: startup ? "startup" : "scheduled" },
      }));
    } catch { return undefined; }
  };
}

export function createHintTracer(observability, clean) {
  return (surface, hints) => {
    try {
      const span = observability.getDefaultInstance()?.startSpan({
        type: SpanType.GENERIC, name: "threads.trends." + surface,
        input: { surface: surface === "chat" ? "prompt" : "/threads" },
      });
      span?.end({ output: { count: hints.length, ...(clean ? { hints: clean(hints) } : {}) } });
    } catch { /* 追蹤失敗不影響顯示 */ }
  };
}
