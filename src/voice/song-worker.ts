import { SongError } from "./song-error.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Step = "ready" | "done";
interface Pending {
  step: Step;
  finish: (error?: Error) => void;
  progress?: (line: string) => void;
}

/** 單一模型程序。外層序列化歌曲，因此同時最多只有一個等待中的請求。 */
export class SongWorker {
  private readonly child: ChildProcessWithoutNullStreams;
  private pending?: Pending;
  private closed = false;

  constructor(python: string, args: string[], env: NodeJS.ProcessEnv, private readonly onClose: () => void) {
    this.child = spawn(python, [...args, "--resident"], { env, windowsHide: true, stdio: "pipe" });
    this.child.stderr.resume();
    this.child.once("error", (error: NodeJS.ErrnoException) =>
      this.close(new SongError(error.code === "ENOENT" ? "missing" : "inference")));
    this.child.once("exit", () => this.close());
    this.child.stdin.on("error", () => this.close());
    const lines = createInterface({ input: this.child.stdout });
    lines.on("error", () => this.close());
    lines.on("line", line => {
      const pending = this.pending;
      if (!pending) return;
      if (line === "DFY:" + pending.step) pending.finish();
      else if (line.startsWith("DFY:")) pending.progress?.(line);
    });
  }

  private wait(step: Step, signal: AbortSignal, progress?: (line: string) => void): Promise<void> {
    signal.throwIfAborted();
    if (this.closed || this.pending) throw new SongError("inference");
    return new Promise((resolve, reject) => {
      const stop = () => this.close();
      const timeout = setTimeout(() => this.close(new SongError("timeout")), step === "ready" ? 120000 : 600000);
      signal.addEventListener("abort", stop, { once: true });
      this.pending = {
        step, progress,
        finish: error => {
          this.pending = undefined;
          signal.removeEventListener("abort", stop);
          clearTimeout(timeout);
          if (error) reject(error);
          else resolve();
        },
      };
    });
  }

  ready(signal: AbortSignal): Promise<void> {
    return this.wait("ready", signal);
  }

  run(payload: string | { stage: "giant" | "rvc"; job: string }, signal: AbortSignal, progress: (line: string) => void): Promise<void> {
    const done = this.wait("done", signal, progress);
    this.child.stdin.write(JSON.stringify(payload) + "\n");
    return done;
  }

  close(error = new SongError("inference")): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.finish(error);
    this.child.stdin.destroy();
    if (this.child.exitCode === null && !this.child.killed) this.child.kill();
    this.onClose();
  }
}
