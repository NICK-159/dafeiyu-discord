import type { ChatCompleter } from "../../src/core/llm.js";

type Lane = "voice" | "text" | "memory" | "archive";
const order: Lane[] = ["voice","text","memory","archive"];
type Request = { lane:Lane; run:(signal:AbortSignal)=>Promise<unknown>; done:(value:unknown)=>void; fail:(reason:unknown)=>void };
const background=(lane:Lane)=>lane==="memory" || lane==="archive";

// 僅排入可重試、沒有資料庫副作用的推論請求。寫入與合併一律留在 await 完成之後。
export class InferenceQueue {
  private readonly waiting: Request[]=[];
  private running?: { request:Request; controller:AbortController };
  private timer?: ReturnType<typeof setTimeout>;
  private quietUntil=0;
  interrupted=0;
  constructor(private readonly quietMs=250) {
    if (!Number.isFinite(quietMs) || quietMs<0) throw new Error("無效的閒置等待時間");
  }

  submit<T>(lane:Lane, run:(signal:AbortSignal)=>Promise<T>):Promise<T> {
    return new Promise<T>((resolve,reject)=>{
      if (this.waiting.length>=128 && background(lane)) {
        reject(new Error("背景佇列已滿"));
        return;
      }
      if (background(lane) && !this.waiting.length && !this.running)
        this.quietUntil=performance.now()+this.quietMs;
      this.waiting.push({ lane, run, done:value=>resolve(value as T), fail:reject });
      this.waiting.sort((a,b)=>order.indexOf(a.lane)-order.indexOf(b.lane));
      const active=this.running;
      if (active && background(active.request.lane) && !background(lane) && !active.controller.signal.aborted) {
        this.interrupted++;
        active.controller.abort();
      }
      this.pump();
    });
  }

  auxiliary(factory:(signal:AbortSignal)=>ChatCompleter, lane:"memory"|"archive"="memory"):ChatCompleter {
    return {complete: messages=>this.submit(lane,signal=>factory(signal).complete(messages))};
  }

  private pump() {
    if (this.running) return;
    clearTimeout(this.timer);
    const request=this.waiting[0];
    if (!request) return;
    const delay=this.quietUntil-performance.now();
    if (background(request.lane) && delay>0) {
      this.timer=setTimeout(()=>this.pump(),Math.ceil(delay));
      return;
    }
    this.waiting.shift();
    const controller=new AbortController();
    this.running={request,controller};
    void this.execute(request,controller);
  }

  private async execute(request:Request,controller:AbortController) {
    try {
      const result=await request.run(controller.signal);
      if (!controller.signal.aborted) request.done(result);
    } catch (error) {
      if (!controller.signal.aborted) request.fail(error);
    } finally {
      if (controller.signal.aborted) {
        // 保留被中斷的任務在同級最前面，仍讓語音和文字先跑。
        this.waiting.unshift(request);
        this.waiting.sort((a,b)=>order.indexOf(a.lane)-order.indexOf(b.lane));
      }
      if (!background(request.lane)) this.quietUntil=performance.now()+this.quietMs;
      this.running=undefined;
      this.pump();
    }
  }
}
