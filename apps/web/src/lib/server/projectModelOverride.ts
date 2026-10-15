/**
 * 项目级显式模型覆盖（2026-10-07）：智能体面板选定的文本模型持久化到服务端，成为该项目所有
 * 后台任务入队时的默认来源。任务跟随面板选择（用户决策），而不是各走各的解析链。
 *
 * 与 20260622 折叠掉的项目默认层的区别在「显式」：它只能由用户在项目内选择器主动写出、面板
 * 实时回显、可一键清除回全局链；解析链上不存在读不到的隐藏层。当年删层删的是设置页暗中遗留、
 * 静默压过全局绑定的那层，不是「用户可见的逐项目选择」本身。
 * 见 `docs/fixlog/2026-10-07-项目级模型覆盖.md`。
 *
 * 数据通道：`AgentConversation` 的 ModelPicker → `/api/projects/[projectId]/model-override`
 * → 本模块 → `model_bindings` 的项目行（`projectId` 非空、`slot=default`）→ `defaultModels` /
 * `llm.ts` 的默认解析在全局链之前消费。项目删除时随 `projectDeletion` 一并清理；
 * 连接删除保护（`providerReferenceProtection`）把项目绑定计为引用，删连接前会被拦下。
 * 边界：目前写入口只开放 text（面板选择器的类别）；读按 kind 取行，未来放开其他类别不需要改读取方。
 * 不变量：解析顺序为 项目显式覆盖 → 用户显式默认（personalModels）→ 全局绑定 → 首个启用 provider；
 *   覆盖行的连接失效时与显式默认同一口径硬失败（`connection_unavailable`），不静默回退。
 *   写入口校验三件事：定义对该项目 owner 可见、连接在该 owner 生效层已启用、模型在连接上合法
 *   （与 {@link setPersonalModelDefault} 同一判定，`modelSelectableOnConnection` 共用）。
 */
import { type DbTransaction, type MarkArtLandDb, modelBindings } from "@markartland/db";
import { type ModelKind, newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { encodeModelRef } from "./modelRef";
import { modelSelectableOnConnection } from "./personalModels";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { findVisibleProviderDefinition } from "./providerDefinitions";

/** 一条项目覆盖：哪个 provider 的哪个模型。 */
export interface ProjectModelOverride {
  providerId: string;
  modelName: string;
}

const OVERRIDE_SLOT = "default";

/** 写覆盖时的失败原因；`code` 稳定，路由据此选 HTTP 状态（同 `OwnerModelSourceError` 的约定）。 */
export class ProjectModelOverrideError extends Error {
  /** 不传 `message` 时用 code 当消息；code 稳定，调用方据此选错误响应。 */
  constructor(
    readonly code: "unknown_provider" | "connection_not_enabled" | "model_not_available",
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** 读项目某类模型的显式覆盖；没有行返回 null（调用方继续走全局链）。 */
export function projectModelOverride(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
  kind: ModelKind,
): ProjectModelOverride | null {
  const row = db
    .select({ providerId: modelBindings.providerId, modelName: modelBindings.modelName })
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.projectId, projectId),
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, OVERRIDE_SLOT),
      ),
    )
    .get();
  if (!row) return null;
  return { providerId: row.providerId, modelName: row.modelName };
}

/** 项目覆盖的 ref（`providerId::modelName`）形态；没有覆盖返回 null。 */
export function projectModelOverrideRef(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
  kind: ModelKind,
): string | null {
  const override = projectModelOverride(db, projectId, kind);
  return override ? encodeModelRef(override.providerId, override.modelName) : null;
}

/** 覆盖（或替换）项目某类模型的显式选择；同 `(projectId, kind, slot)` 上一行，重复提交幂等。 */
export function setProjectModelOverride(
  db: MarkArtLandDb,
  projectId: string,
  input: { kind: ModelKind; providerId: string; modelName: string },
): void {
  // 覆盖跟着项目的 owner 解析凭证层：项目行已删（ownerId null）时没有任何可见定义，直接按
  // unknown_provider 拒绝，不写一行永远解析不到的覆盖。
  const ownerId = resolveOwnerIdForProject(db, projectId);
  if (!ownerId) throw new ProjectModelOverrideError("unknown_provider");
  const def = findVisibleProviderDefinition(db, ownerId, input.providerId);
  if (!def) throw new ProjectModelOverrideError("unknown_provider");
  const effective = enabledProviderConfigsForOwner(db, ownerId).find(
    (entry) => entry.config.providerId === input.providerId,
  );
  if (!effective) throw new ProjectModelOverrideError("connection_not_enabled");
  if (!modelSelectableOnConnection(def, effective.config, input.kind, input.modelName)) {
    throw new ProjectModelOverrideError("model_not_available");
  }

  const existing = db
    .select({ id: modelBindings.id })
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.projectId, projectId),
        eq(modelBindings.kind, input.kind),
        eq(modelBindings.slot, OVERRIDE_SLOT),
      ),
    )
    .get();
  if (existing) {
    db.update(modelBindings)
      .set({ providerId: input.providerId, modelName: input.modelName })
      .where(eq(modelBindings.id, existing.id))
      .run();
  } else {
    db.insert(modelBindings)
      .values({
        id: newId("bnd"),
        projectId,
        kind: input.kind,
        slot: OVERRIDE_SLOT,
        providerId: input.providerId,
        modelName: input.modelName,
      })
      .run();
  }
}

/** 清除项目某类模型的显式覆盖，之后该项目回到全局解析链。幂等，没设过也是空操作。 */
export function clearProjectModelOverride(
  db: MarkArtLandDb,
  projectId: string,
  kind: ModelKind,
): void {
  db.delete(modelBindings)
    .where(
      and(
        eq(modelBindings.projectId, projectId),
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, OVERRIDE_SLOT),
      ),
    )
    .run();
}
