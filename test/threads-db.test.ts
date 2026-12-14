import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase } from "../src/memory/db.js";
import { initializeTrendTables } from "../src/memory/threads-db.js";
import { resolveDatabasePath } from "../src/config.js";
import { startTrends } from "../src/threads-trends.js";

function fixture(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "fish-main-db-"));
  const dbPath = resolveDatabasePath({ DB_PATH: "store/custom.sqlite" }, root);
  const db = openDatabase(dbPath);
  const legacy = join(root, "data", "threads-trends.sqlite");
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dbPath, db, legacy };
}

test("無舊檔時，背景閱讀只使用指定主庫", t => {
  const { root, dbPath, db, legacy } = fixture(t);
  const client = startTrends(root, { url: "http://localhost", key: "test" }, { dbPath, followBot: true });
  assert.ok(client);
  try {
    assert.ok(db.prepare("SELECT 1 FROM threads_trends WHERE id=1").get());
    assert.equal(existsSync(legacy), false);
    assert.equal(existsSync(join(root, "data", "dafeiyu.sqlite")), false);
  } finally { client.close(); }
});

test("匯入所有見聞與排程一次，保留主庫和舊檔，不繼承舊租約", t => {
  const { root, db, legacy, dbPath } = fixture(t);
  db.exec("CREATE TABLE other(value); INSERT INTO other VALUES (42)");
  const old = openDatabase(legacy);
  try {
    old.exec(`CREATE TABLE trends(id, topics, fetched, due, lease);
      INSERT INTO trends VALUES(1, '[1]', 100, 200, 300);
      CREATE TABLE guild_trends(guild, topics, fetched);
      INSERT INTO guild_trends VALUES('g', '[2]', 101);
      CREATE TABLE trend_seen(key, at);
      INSERT INTO trend_seen VALUES('k', 99);`);
    assert.equal(initializeTrendTables(db, root), true);
    assert.deepEqual({ ...db.prepare("SELECT * FROM threads_trends").get() },
      { id: 1, topics: "[1]", fetched: 100, due: 200, lease: 0 });
    assert.equal(db.prepare("SELECT topics FROM threads_guild_trends WHERE guild='g'").get()?.topics, "[2]");
    assert.equal(db.prepare("SELECT at FROM threads_trend_seen WHERE key='k'").get()?.at, 99);
    db.exec("DELETE FROM threads_trend_seen; UPDATE threads_trends SET lease=400");
    const other = openDatabase(dbPath);
    try { assert.equal(initializeTrendTables(other, root), false); } finally { other.close(); }
    assert.equal(db.prepare("SELECT * FROM threads_trend_seen").get(), undefined);
    assert.equal(db.prepare("SELECT lease FROM threads_trends").get()?.lease, 400);
    assert.equal(old.prepare("SELECT lease FROM trends").get()?.lease, 300);
    assert.equal(db.prepare("SELECT value FROM other").get()?.value, 42);
  } finally { old.close(); }
});

test("舊表不完整時回滾，修復後可重試，支援沒有群組表的舊版本", t => {
  const { root, db, legacy } = fixture(t);
  const old = openDatabase(legacy);
  try {
    old.exec("CREATE TABLE trends(id,topics,fetched,due); INSERT INTO trends VALUES(1,'[]',10,20); CREATE TABLE trend_seen(key)");
    assert.throws(() => initializeTrendTables(db, root));
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='threads_trends'").get(), undefined);
    old.exec("ALTER TABLE trend_seen ADD COLUMN at INTEGER");
    assert.equal(initializeTrendTables(db, root), true);
    assert.equal(db.prepare("SELECT due FROM threads_trends").get()?.due, 20);
  } finally { old.close(); }
});
