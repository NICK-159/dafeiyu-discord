import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("GPT-SoVITS 停頓候選：保護標點、語言邊界及短停頓", (t) => {
  const result = spawnSync(process.env.GSV_TEST_PYTHON || "python", ["-B", "test/gsv_pause_repair_test.py"], {
    encoding: "utf8", timeout: 30000,
    env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("未安裝 Python");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
});
