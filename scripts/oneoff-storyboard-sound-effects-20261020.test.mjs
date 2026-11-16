/**
 * 守护存量音效转换、备份恢复和原样保留边界。
 * 原始失败：docs/fixlog/2026-10-20-storyboard-sound-effects.md。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VideoDescSchema } from "../packages/shared/dist/storyboard.js";
import { planMigration, repairSoundEffects } from "./oneoff-storyboard-sound-effects-20261020.mjs";
const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
const Database = require("better-sqlite3");

function fixture(t, descs) {
  const dir = mkdtempSync(join(tmpdir(), "muvka-sfx-"));
  const db = new Database(join(dir, "fixture.sqlite"));
  db.exec(
    "CREATE TABLE storyboards (id TEXT PRIMARY KEY, video_desc TEXT, image TEXT DEFAULT 'keep.png')",
  );
  for (const [i, desc] of descs.entries()) {
    db.prepare("INSERT INTO storyboards (id, video_desc) VALUES (?, ?)").run(
      String(i),
      JSON.stringify(desc),
    );
  }
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, backupPath: join(dir, "backup.sqlite") };
}

test("regression: 分镜图片因字符串音效校验失败（2026-10-20）", async (t) => {
  const structured = { text: "关门", category: "sfx.door", atSec: 1.2 };
  const desc = {
    visual: "窗边人物",
    soundEffects: ["雨声", structured, "一声沉闷心跳"],
    extraFact: { keep: true },
  };
  const { db, backupPath } = fixture(t, [desc, { visual: "已正确", soundEffects: [structured] }]);
  const before = db.prepare("SELECT * FROM storyboards ORDER BY id").all();
  const invalid = VideoDescSchema.safeParse(desc);
  assert.equal(invalid.success, false);
  assert.deepEqual(invalid.error.issues[0].path, ["soundEffects", 0]);
  // zod 4 不再提供 v3 的 `issue.received`；期望类型留在 `expected`，实参类型只在 `message` 里。
  assert.equal(invalid.error.issues[0].expected, "object");
  assert.match(invalid.error.issues[0].message, /received string/);
  assert.equal((await repairSoundEffects(db, backupPath)).changed, 1);
  const after = db.prepare("SELECT * FROM storyboards ORDER BY id").all();
  const converted = JSON.parse(after[0].video_desc);
  VideoDescSchema.parse(converted);
  assert.deepEqual(converted, {
    ...desc,
    soundEffects: [
      { text: "雨声", category: "other" },
      structured,
      { text: "一声沉闷心跳", category: "other" },
    ],
  });
  assert.equal(after[0].image, before[0].image);
  assert.deepEqual(after[1], before[1]);
  assert.equal((await repairSoundEffects(db, backupPath)).changed, 0);
  const restored = new Database(backupPath, { readonly: true });
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM storyboards ORDER BY id").all(), before);
  } finally {
    restored.close();
  }
});

test("previews without writing", (t) => {
  const { db } = fixture(t, [{ soundEffects: ["雨声"] }]);
  const before = db.prepare("SELECT * FROM storyboards").all();
  assert.equal(planMigration(db).length, 1);
  assert.deepEqual(db.prepare("SELECT * FROM storyboards").all(), before);
});

test("rejects invalid batch before writing", async (t) => {
  const { db, backupPath } = fixture(t, [{ soundEffects: ["雨声"] }, { soundEffects: [""] }]);
  const before = db.prepare("SELECT * FROM storyboards").all();
  assert.throws(() => planMigration(db));
  await assert.rejects(repairSoundEffects(db, backupPath));
  assert.deepEqual(db.prepare("SELECT * FROM storyboards").all(), before);
});

test("preserves structured or absent effects byte for byte", async (t) => {
  const { db, backupPath } = fixture(t, [
    { visual: "空镜" },
    { soundEffects: [] },
    { soundEffects: [{ text: "风声", category: "amb.wind" }] },
  ]);
  const before = db.prepare("SELECT * FROM storyboards").all();
  assert.deepEqual(planMigration(db), []);
  assert.equal((await repairSoundEffects(db, backupPath)).changed, 0);
  assert.deepEqual(db.prepare("SELECT * FROM storyboards").all(), before);
});

test("backup failure leaves all rows unchanged", async (t) => {
  const { db, backupPath } = fixture(t, [{ soundEffects: ["雨声"] }]);
  const before = db.prepare("SELECT * FROM storyboards").all();
  await assert.rejects(repairSoundEffects(db, join(backupPath, "missing.sqlite")));
  assert.deepEqual(db.prepare("SELECT * FROM storyboards").all(), before);
});

test("concurrent edit during backup rolls back the entire batch", async (t) => {
  const { db, backupPath } = fixture(t, [
    { soundEffects: ["雨声"] },
    { soundEffects: ["纸张摩擦声"] },
  ]);
  const originalBackup = db.backup.bind(db);
  db.backup = async (...args) => {
    await originalBackup(...args);
    db.prepare("UPDATE storyboards SET video_desc = ? WHERE id = '1'").run(
      JSON.stringify({ visual: "并发修订", soundEffects: [] }),
    );
  };
  await assert.rejects(repairSoundEffects(db, backupPath), /changed/);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT video_desc FROM storyboards WHERE id = '0'").get().video_desc)
      .soundEffects,
    ["雨声"],
  );
  assert.equal(
    JSON.parse(db.prepare("SELECT video_desc FROM storyboards WHERE id = '1'").get().video_desc)
      .visual,
    "并发修订",
  );
});
