/**
 * 一次性收敛脚本（2026-10-05）：把 7 份 studio ComfyUI 工作流注册进 `comfy_api_files`，
 * 并把系统默认 image/video 绑定切到 studio t2i / i2v。
 *
 * 背景见 docs/designs/2026-10-05-studio供应商切换.md 与 packages/providers/comfy-workflows/README.md
 * 的 provenance 说明：模板为服务器 /data/studio/workflows/ 原件（scp 只读取回，字节原样），ID 与
 * `packages/providers/src/productionProfiles.ts` 的 `COMFYUI_LOCAL_WORKFLOW_IDS` 钉住值一致，
 * 由 `apps/web/src/lib/server/creationGenerationRegistry.test.ts` 契约测试锁定。
 *
 * 前置条件：`comfy_api_files` 为空行或同 id 行（内容寻址幂等，重跑安全）。
 * 派发只读 `json` 原文并在派发时重新分析（见 workers.ts 的 `resolveComfyWorkflow`），
 * `meta` 与现有旧行一致置 null。
 * 用法：node scripts/oneoff-import-studio-workflows-20261005.mjs
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const Database = require("better-sqlite3");

const DB_PATH = `${process.env.USERPROFILE}\\.markartland\\markartland.sqlite`;
const WORKFLOW_DIR = new URL("../packages/providers/comfy-workflows/", import.meta.url);

const WORKFLOWS = [
  {
    kind: "image",
    name: "Qwen-Image Studio · 文生图",
    file: "studio_image_t2i_qwenimage21.json",
    id: "cwf_f817693253ecf259",
  },
  {
    kind: "image",
    name: "Qwen-Image Studio · 单参考",
    file: "studio_image_ref1_qwenimage21.json",
    id: "cwf_297fca0714da74cd",
  },
  {
    kind: "image",
    name: "Qwen-Image Studio · 双参考",
    file: "studio_image_ref2_qwenimage21.json",
    id: "cwf_6c44ccc51663012c",
  },
  {
    kind: "video",
    name: "MiniMax H3 Studio · 文生视频",
    file: "studio_video_t2v_h3.json",
    id: "cwf_e50510508dc7e55e",
  },
  {
    kind: "video",
    name: "MiniMax H3 Studio · 图生视频",
    file: "studio_video_i2v_h3.json",
    id: "cwf_1581cded21e80cd9",
  },
  {
    kind: "video",
    name: "MiniMax H3 Studio · 首尾帧",
    file: "studio_video_fl2v_h3.json",
    id: "cwf_9e5a1c497185d1bb",
  },
  {
    kind: "video",
    name: "MiniMax H3 Studio · 口型配音",
    file: "studio_video_lipsync_h3.json",
    id: "cwf_85a4295c9b6302f1",
  },
];

/** 默认绑定切换：kind → 钉住的工作流行 id 的模型名（与 productionProfiles 的 modelName 一致）。 */
const DEFAULT_BINDING_UPDATES = [
  { kind: "image", modelName: "comfyui-studio-image-t2i:cwf_f817693253ecf259" },
  { kind: "video", modelName: "comfyui-minimax-h3-studio-i2v:cwf_1581cded21e80cd9" },
];

const stableId = (kind, name, json) =>
  `cwf_${createHash("sha256").update(`${kind}\u0000${name}\u0000${json}`).digest("hex").slice(0, 16)}`;

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

const run = db.transaction(() => {
  let inserted = 0;
  let skipped = 0;
  for (const workflow of WORKFLOWS) {
    const json = readFileSync(new URL(workflow.file, WORKFLOW_DIR), "utf8");
    const id = stableId(workflow.kind, workflow.name, json);
    if (id !== workflow.id) {
      throw new Error(`id mismatch for ${workflow.file}: computed ${id}, pinned ${workflow.id}`);
    }
    const existing = db.prepare("SELECT id, status FROM comfy_api_files WHERE id = ?").get(id);
    if (existing) {
      console.log(`skip ${workflow.file}: row ${id} already ${existing.status}`);
      skipped += 1;
      continue;
    }
    db.prepare(
      "INSERT INTO comfy_api_files (id, name, kind, json, status, error_reason, meta, created_at) VALUES (?, ?, ?, ?, 'ready', NULL, NULL, ?)",
    ).run(id, workflow.name, workflow.kind, json, Date.now());
    console.log(`insert ${workflow.file} → ${id} (${workflow.kind}, ready)`);
    inserted += 1;
  }

  let rebound = 0;
  for (const binding of DEFAULT_BINDING_UPDATES) {
    const result = db
      .prepare(
        "UPDATE model_bindings SET model_name = ? WHERE project_id IS NULL AND kind = ? AND slot = 'default'",
      )
      .run(binding.modelName, binding.kind);
    console.log(
      `binding ${binding.kind} → ${binding.modelName} (${result.changes} row(s) updated)`,
    );
    rebound += result.changes;
  }
  return { inserted, skipped, rebound };
});

const { inserted, skipped, rebound } = run();
const rows = db
  .prepare("SELECT id, kind, name, status FROM comfy_api_files ORDER BY created_at")
  .all();
console.log(`comfy_api_files now has ${rows.length} row(s):`);
for (const row of rows) console.log(`  ${row.id} ${row.kind} ${row.status} ${row.name}`);
const bindings = db
  .prepare(
    "SELECT kind, model_name FROM model_bindings WHERE project_id IS NULL AND slot = 'default'",
  )
  .all();
for (const binding of bindings) console.log(`default ${binding.kind}: ${binding.model_name}`);
console.log(`${inserted} inserted, ${skipped} skipped, ${rebound} binding(s) updated`);
db.close();
