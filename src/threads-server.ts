import { loadEnv } from "./config.js";
import { readerServer } from "./threads-http.js";
import { readThreads } from "./threads-browser.js";

loadEnv();
const host = process.env.THREADS_CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1";
readerServer(process.env.THREADS_READER_KEY?.trim() ?? "", readThreads).listen(8787, host, () =>
  console.log("Threads 唯讀服務已啟動。"),
);
