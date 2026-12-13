import { SpanType } from "@mastra/core/observability";

const hidden = "[已遮蔽]";
const credential = /(?:authorization|cookie|passw(?:or)?d|password|secret|credential|(?:api|reader|stream)[_-]?key|(?:^|[_-])token$|accessToken|refreshToken|密碼|金鑰|權杖)/i;

export function createRedactor(env = process.env) {
  const values = [...new Set(Object.entries(env)
    .filter(([key,value]) => value && value.length >= 5 &&
      (credential.test(key) || /(?:TOKEN|KEY|_URL|_PATH|_DIR|_MODEL|_CHANNELS|_ID|_HOST)$/i.test(key)))
    .map(([,value]) => value.trim()).filter(v => v.length >= 5))].sort((a,b) => b.length-a.length);
  function text(value) {
    if (/^data:[^,]*;base64,/i.test(value)) {
      const comma = value.indexOf(",");
      const mime = /^data:(image\/[a-z0-9.+-]+);/i.exec(value)?.[1] ?? "binary";
      return "[" + mime + " " + Buffer.byteLength(value.slice(comma + 1), "base64") + " bytes]";
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) return hidden;
    let out = value;
    for (const secret of values) if (out.includes(secret)) out = out.replaceAll(secret, hidden);
    return out
      .replace(/data:[^,\s]*;base64,[a-zA-Z0-9+/=]+/gi, "[附件]")
      .replace(/(https?:\/\/)[^\s/]+:[^\s/@]+@/gi, "$1[已遮蔽]@")
      .replace(/(?:authorization|set-cookie|cookie)\s*[:=][^\r\n]+/gi, hidden)
      .replace(/\b(?:Bearer|Bot|Basic)\s+[\w./=+-]{6,}/gi, hidden)
      .replace(/(?:https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/|rtmps?:\/\/)[^\s"'<>]+/gi, hidden)
      .replace(/(?:\b(?:sk-|gh[pousr]_|github_pat_|AIza|mfa\.)[\w.-]{10,}|[\w-]{20,}\.[\w-]{5,}\.[\w-]{18,})/g, hidden)
      .replace(/(?:[a-z0-9_-]{0,48}(?:key|token|password|secret|passwd|credential)|金鑰|密碼|權杖)["']?\s*[:=：]\s*["']?[^"'\s&,}]+/gi, hidden)
      .replace(/(?:\b[A-Z]:[\\/]|\/(?:home|Users)\/)[^\r\n"<>]+/gi, "[本機路徑]")
      .replace(/\b\d{17,20}\b/g, "[ID]");
  }
  function clean(value, depth = 0) {
    if (depth > 16) return hidden;
    if (typeof value === "string") {
      if (/^\s*[\[{]/.test(value)) {
        try { return JSON.stringify(clean(JSON.parse(value), depth + 1)); } catch { /* 一般文字 */ }
      }
      return text(value);
    }
    if (value?.type === "image" && value.image != null) return { type: "image", image: "[附件]" };
    if (value?.type === "file" && /^image\//i.test(value.mediaType) && value.data != null) {
      return { type: "file", mediaType: value.mediaType, data: "[附件]" };
    }
    if (Array.isArray(value)) return value.map(v => clean(v, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
      .map(([k,v]) => [text(k), credential.test(k) ? hidden : clean(v, depth + 1)]));
    return value;
  }
  return value => clean(value);
}

// 一輪一份，僅收集送往 Strata 的訊息與工具定義，不讀 HTTP headers、模型連線設定或思考鏈。
export function captureTurn(plan, clean, preview) {
  const question = clean(plan.question);
  const steps = [];
  const tools = new Map();
  const previews = new WeakMap();
  let answer;
  return {
    beginStep() {
      const attempts = [];
      steps.push(attempts);
      const index = steps.length;
      return {
        request(messages, definitions) {
          const input = clean({ messages, tools: definitions ?? [] });
          const items = preview?.(messages);
          if (items?.length) previews.set(input, items);
          attempts.push({ input });
        },
        response(result) {
          const output = clean({ text: result.content, toolCalls: result.toolCalls });
          attempts.at(-1).output = output;
          for (const [i, call] of (output.toolCalls ?? []).entries()) {
            let args = call.arguments;
            try { args = JSON.parse(args); } catch { /* 保留已遮蔽的無效參數供診斷 */ }
            tools.set("step_" + index + "_" + i, { input: { name: call.name, arguments: args } });
          }
        },
      };
    },
    tool(id, result) {
      const call = tools.get(id);
      if (call) call.output = { result: clean(result) };
    },
    finish(text) { answer = clean(text); },
    attach(span, saved) {
      let input, output, items;
      const first = steps[0]?.[0];
      const last = steps.at(-1)?.at(-1);
      switch (span.type) {
        case SpanType.WORKFLOW_RUN:
        case SpanType.WORKFLOW_STEP:
          input = { ...plan.info, question };
          output = { answer };
          break;
        case SpanType.AGENT_RUN:
          input = { question, tools: plan.toolNames };
          output = last?.output;
          break;
        case SpanType.MODEL_GENERATION:
          input = first?.input;
          output = last?.output;
          break;
        case SpanType.MODEL_STEP:
        case SpanType.MODEL_INFERENCE: {
          const attempts = steps[span.attributes?.stepIndex];
          const request = attempts?.at(-1);
          items = previews.get(request?.input);
          input = attempts?.length > 1 ? { ...request.input, previous: attempts.slice(0,-1) } : request?.input;
          output = request?.output;
          break;
        }
        case SpanType.TOOL_CALL: {
          const tool = tools.get(span.attributes?.toolCallId ?? span.input?.id);
          input = tool?.input;
          output = tool?.output;
          break;
        }
      }
      if (input) {
        saved.input = input;
        items ??= previews.get(input);
        if (items) saved.metadata = { dafeiyuPreviews: items };
      }
      if (output) saved.output = { ...saved.output, ...output };
      if (span.errorInfo) saved.output = { ...saved.output, status: "執行中斷" };
    },
  };
}
