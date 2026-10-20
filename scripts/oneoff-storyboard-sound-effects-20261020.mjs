/**
 * 一次性维护：历史分镜字符串音效转为当前结构，不被产品运行期引用。
 * 设计：docs/designs/2026-10-20-分镜存量音效转换.md；默认预览，--apply 才备份并写入。
 * 缺失类别固定为 other，保留未分类事实，不凭原文推断声源类别。
 */
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataRoot } from "../packages/db/dist/dataRoot.js";
import { VideoDescSchema } from "../packages/shared/dist/storyboard.js";

/** 只收集含旧字符串的行；整批通过当前契约后才能进入备份与事务。 */
export function planMigration(db) {
  const changes = [];
  for (const row of db.prepare("SELECT id, video_desc FROM storyboards").all()) {
    const desc = JSON.parse(row.video_desc);
    if (
      !Array.isArray(desc?.soundEffects) ||
      !desc.soundEffects.some((effect) => typeof effect === "string")
    )
      continue;
    const next = {
      ...desc,
      soundEffects: desc.soundEffects.map((effect) =>
        typeof effect === "string" ? { text: effect, category: "other" } : effect,
      ),
    };
    VideoDescSchema.parse(next);
    changes.push({ id: row.id, before: row.video_desc, after: JSON.stringify(next) });
  }
  return changes;
}

/** 先完成在线备份，再整批 CAS；备份期间的并发修改不得被旧快照覆盖。 */
export async function repairSoundEffects(db, backupPath) {
  const changes = planMigration(db);
  if (!changes.length) return { changed: 0, backupPath: null };
  if (existsSync(backupPath)) throw new Error("Backup path already exists");
  await db.backup(backupPath);
  db.transaction(() => {
    const update = db.prepare(
      "UPDATE storyboards SET video_desc = ? WHERE id = ? AND video_desc = ?",
    );
    for (const change of changes) {
      if (update.run(change.after, change.id, change.before).changes !== 1) {
        throw new Error("Storyboard changed during backup; no migration applied");
      }
    }
  }).immediate();
  return { changed: changes.length, backupPath };
}

/** CLI 使用 Data Root 唯一 owner；备份为宿主路径，不存入 Git 或媒体引用。 */
async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply"))
    throw new Error("Usage: node scripts/oneoff-storyboard-sound-effects-20261020.mjs [--apply]");
  const apply = args.includes("--apply");
  const require = createRequire(new URL("../packages/db/package.json", import.meta.url));
  const Database = require("better-sqlite3");
  const root = dataRoot();
  const db = new Database(join(root, "muvka.sqlite"), { readonly: !apply, fileMustExist: true });
  try {
    const planned = planMigration(db).length;
    if (!apply || !planned) {
      console.log(JSON.stringify({ mode: apply ? "apply" : "preview", planned, changed: 0 }));
      return;
    }
    const backupPath = join(
      root,
      "backups",
      `storyboard-sound-effects-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`,
    );
    mkdirSync(dirname(backupPath), { recursive: true });
    console.log(JSON.stringify({ mode: "apply", ...(await repairSoundEffects(db, backupPath)) }));
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
