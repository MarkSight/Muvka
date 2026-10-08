/**
 * 内置 studio ComfyUI 工作流的幂等注册：启动或保存已启用连接时，把随仓库提交的 studio 工作流
 * JSON 登记进 `comfy_api_files`，让创作页的本地派发不必先手工导入。
 *
 * 数据通道：`packages/providers/comfy-workflows/*.json`（外部不可变契约，只读）→ 本模块 →
 * `systemConfigCommands.ensureComfyWorkflowFile`（内容寻址、已存在不改状态）→ 新行再走与
 * `/api/comfy-files` 相同的后台适配（`adaptComfyWorkflow`，失败只把该行标 failed）。
 * 不变量：行 id 必须等于 `COMFYUI_LOCAL_WORKFLOW_IDS` 钉住的值（`creationGenerationRegistry.test.ts`
 * 锁定 id = 文件哈希）；文件缺失或哈希对不上时跳过并记录原因，绝不写出一个对不上的 id。
 * 边界：只登记 studio 系列；不写 `model_bindings` 默认绑定，不改 workflow JSON 内容。
 * 启动及保存入口隔离登记异常，ComfyUI 连接的主流程不能因为注册失败而失败。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type MarkArtLandDb, and, eq, providerConfigs } from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_FILES, COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { adaptComfyWorkflow } from "./comfyAdapt";
import {
  comfyWorkflowStableId,
  ensureComfyWorkflowFile,
  failComfyWorkflowFile,
} from "./dataObjects/systemConfigCommands";

/** 跳过某个工作流的原因：文件读不到，或内容哈希与钉住的 id 对不上。 */
export type StudioWorkflowSkipReason = "file_missing" | "id_mismatch";

/** 一次注册的结果：新建的行 id、已存在而未改动的行 id、被跳过的条目。 */
export interface BuiltinStudioWorkflowResult {
  created: string[];
  existing: string[];
  skipped: { key: string; reason: StudioWorkflowSkipReason }[];
}

const WORKFLOW_DIR_SEGMENTS = ["packages", "providers", "comfy-workflows"] as const;

/**
 * 启动时补齐已启用连接需要的当前工作流；升级后的旧连接不必重新拨启用开关。
 * 工作流为进程共享资源，只判断是否存在已启用的内置 ComfyUI，不读取任何凭证。
 * 登记失败只留下固定分类日志，目录仍按实际存在性判定，不阻断宿主或连接保存。
 */
export function restoreEnabledBuiltinStudioWorkflows(db: MarkArtLandDb): void {
  const enabled = db
    .select({ id: providerConfigs.id })
    .from(providerConfigs)
    .where(and(eq(providerConfigs.providerId, "comfyui"), eq(providerConfigs.enabled, true)))
    .get();
  if (!enabled) return;
  try {
    ensureBuiltinStudioWorkflows(db);
  } catch {
    console.error("[comfy-studio-workflows] registration_failed");
  }
}

/**
 * 工作流目录的候选位置：优先按进程工作目录向上找 monorepo 根（next dev / start 与打包启动器都从
 * 仓库内启动），再退回本文件相对源码布局的位置。取第一个真实存在的目录。
 */
function workflowDirCandidates(): string[] {
  const out: string[] = [];
  let cursor = resolve(process.cwd());
  for (let depth = 0; depth < 5; depth += 1) {
    out.push(join(cursor, ...WORKFLOW_DIR_SEGMENTS));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  try {
    out.push(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..", ...WORKFLOW_DIR_SEGMENTS),
    );
  } catch {
    // 打包后 import.meta.url 可能不是 file: URL，候选里已有 cwd 路径，忽略即可。
  }
  return out;
}

/** 默认读取：在候选目录里找文件；读不到返回 null。 */
function readBundledWorkflow(file: string): string | null {
  for (const dir of workflowDirCandidates()) {
    const path = join(dir, file);
    if (existsSync(path)) return readFileSync(path, "utf8");
  }
  return null;
}

/**
 * 确保内置 studio 工作流都已登记。重复调用安全：已存在的行原样保留（不重置适配状态、不重复适配）。
 *
 * `readWorkflowJson` 与 `adapt` 只为测试注入：前者返回 `null` 表示文件缺失、返回 `undefined` 表示
 * 走默认读取；后者缺省为真实适配流程。
 */
export function ensureBuiltinStudioWorkflows(
  db: MarkArtLandDb,
  options: {
    readWorkflowJson?: (file: string) => string | null | undefined;
    adapt?: (db: MarkArtLandDb, fileId: string) => Promise<unknown>;
  } = {},
): BuiltinStudioWorkflowResult {
  const adapt = options.adapt ?? adaptComfyWorkflow;
  const result: BuiltinStudioWorkflowResult = { created: [], existing: [], skipped: [] };

  for (const entry of COMFYUI_LOCAL_WORKFLOW_FILES) {
    if (!entry.key.startsWith("studio")) continue;
    const override = options.readWorkflowJson?.(entry.file);
    const json = override !== undefined ? override : readBundledWorkflow(entry.file);
    if (json === null) {
      result.skipped.push({ key: entry.key, reason: "file_missing" });
      continue;
    }
    const pinnedId = COMFYUI_LOCAL_WORKFLOW_IDS[entry.key];
    if (comfyWorkflowStableId(entry.kind, entry.name, json) !== pinnedId) {
      result.skipped.push({ key: entry.key, reason: "id_mismatch" });
      continue;
    }
    const { row, created } = ensureComfyWorkflowFile(db, {
      name: entry.name,
      kind: entry.kind,
      json,
    });
    if (!created) {
      result.existing.push(row.id);
      continue;
    }
    result.created.push(row.id);
    // 与导入入口同一条后台适配；适配崩溃只标记该行失败，不影响注册。
    void Promise.resolve(adapt(db, row.id)).catch(() => {
      failComfyWorkflowFile(db, row.id, "adaptation crashed");
    });
  }
  return result;
}
