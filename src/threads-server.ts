import { loadEnv } from "./config.js";
import { readerServer } from "./threads-http.js";
import { readThreads } from "./threads-browser.js";

if (!process.env.THREADS_READER_KEY) loadEnv();
const host = process.env.THREADS_CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1";
const server = readerServer(process.env.THREADS_READER_KEY?.trim() ?? "", readThreads);
// 同時啟動兩個入口時由作業系統裁決，只有一個程序能提供服務。
server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error.code === "EADDRINUSE" ? "Threads Reader 連接埠已使用。" : "Threads Reader 啟動失敗。");
  process.exitCode = 1;
});
server.listen({ port: 8787, host, exclusive: true }, () => console.log("Threads 唯讀服務已啟動。"));
