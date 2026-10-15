/**
 * 模型工作流图的命令 owner：`workflowDefinitions`、`operationNodeRevisions`、
 * `operationEdges` 与命令回执 `operationCommandReceipts` 四张表的唯一写入口。
 *
 * 数据通道：调用方 → 本模块的五个导出命令 → 单事务写库 → `operationReadModel.ts` 组装读模型；
 * 目前还没有页面 / API / Agent 调用方，只有测试在用这五个命令。
 * 边界：本模块不执行图，也不做鉴权；项目与用户归属由调用方（路由的 `requireProject`）建立。
 * 不变量：
 *   1. 命令在事务内先校验后写入，失败零半写；节点只追加修订行，不原地改旧行；
 *   2. `requestId` 是幂等键，按「项目 + requestId」去重：同键同入参返回首次结果，
 *      同键换了命令或入参报 `stale_revision`；失败不写回执，可用同一 `requestId` 重试；
 *   3. `expectedRevision` 是 CAS 条件，更新与归档按最新修订号比对，不匹配报 `stale_revision`；
 *   4. 每次写入都把工作流自身的修订号 +1，并把 `state` 落回 `draft`；
 *   5. 新建图不得创建 legacy-only 类型（TTS、口型），显式 `legacyOnly` 只给历史导入用；
 *   6. 项目隔离：项目和所有引用都按 `projectId` 校验，跨项目或查不到一律
 *      `reference_unavailable`，不区分「不存在」与「不属于本项目」。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是该聚合的 command owner（query owner 是 `operationReadModel.ts`），注释里不得出现
 * 调用形态的表写入。
 *
 * @see docs/designs/2026-09-07-模型工作流节点架构设计.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */
import { createHash } from "node:crypto";
import { operationCommandReceipts } from "@markartland/db";
import {
  type DbTransaction,
  type MarkArtLandDb,
  operationEdges,
  operationNodeRevisions,
  projects,
  workflowDefinitions,
} from "@markartland/db";
import {
  NonNegativeIntSchema,
  PlanIdSchema,
  type ProductionResult,
  newId,
  productionError,
  productionOk,
} from "@markartland/shared";
import {
  EDGE_TYPES,
  type EdgeType,
  type OperationEdge,
  OperationEdgeConditionSchema,
  OperationEdgeSchema,
  validateOperationGraph,
} from "@markartland/shared/operationGraph";
import {
  type DeploymentBinding,
  DeploymentBindingSchema,
  LEGACY_ONLY_KINDS,
  OPERATION_KINDS,
  OPERATION_NODE_CATEGORIES,
  type OperationKind,
  type OperationNode,
  type OperationNodeCategory,
  OperationNodeSchema,
  OperationPortsSchema,
  OperationRevisionSchema,
  type WorkflowDefinitionRevision,
  isLegacyOnlyKind,
  validateNodeKindCategory,
  validatePortUniqueness,
} from "@markartland/shared/operationNode";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

// ── 入参 schema：所有命令先校验再碰数据库 ─────────────────────────────────────────────────

/**
 * 工作流与操作共用的预算子对象；`.strict()`，不接受多余键。
 */
const BudgetSpecSchema = z
  .object({
    /** 硬上限，单位是货币最小单位（如「分」）；null 表示不设上限。 */
    hardCapMinor: z.number().int().nonnegative().nullable().default(null),
    /** 货币代码，3～8 位，缺省 `USD`。 */
    currency: z.string().min(3).max(8).default("USD"),
  })
  .strict();

/**
 * 新建工作流定义的入参。
 *
 * 同一个 `workflowId` 再次提交且标签、描述、默认绑定、预算完全一致时返回已有定义
 * （`reused: true`）；内容不同报 `stale_revision`。
 */
export const CreateWorkflowInputSchema = z
  .object({
    /** 项目隔离键；工作流必须建在该项目中。 */
    projectId: PlanIdSchema,
    /** 调用方指定的稳定工作流 id；同 id 重复提交走幂等判定。 */
    workflowId: PlanIdSchema,
    /** 展示名，最长 120 字符。 */
    label: z.string().max(120).default(""),
    /** 说明，最长 2000 字符。 */
    description: z.string().max(2000).default(""),
    /** 节点未显式绑定时的部署绑定；null 表示不指定。 */
    defaultBinding: DeploymentBindingSchema.nullable().default(null),
    /** 预算上限，缺省是不设上限的空对象。 */
    budget: BudgetSpecSchema.default({}),
    /** 幂等去重键，见文件头。 */
    requestId: z.string().min(1).max(200),
  })
  .strict();
/** {@link CreateWorkflowInputSchema} 的输入类型（default 字段可省略）。 */
export type CreateWorkflowInput = z.input<typeof CreateWorkflowInputSchema>;

/**
 * 往工作流里添加一个节点的入参。
 *
 * 同 id 节点已存在时按内容判幂等：一致返回已有节点（`reused: true`），不一致报
 * `stale_revision`；已归档的 id 不可复用。
 */
export const AddOperationInputSchema = z
  .object({
    /** 项目隔离键。 */
    projectId: PlanIdSchema,
    /** 目标工作流。 */
    workflowId: PlanIdSchema,
    /** 调用方指定的稳定节点 id。 */
    operationId: PlanIdSchema,
    /** 节点类别，取值见 `OPERATION_NODE_CATEGORIES`；决定是否绑定可执行 adapter。 */
    category: z.enum(OPERATION_NODE_CATEGORIES),
    /** 执行类型；null 表示纯结构节点（如分组、备注）。 */
    kind: z.enum(OPERATION_KINDS).nullable().default(null),
    /** 展示名，最长 120 字符。 */
    label: z.string().max(120).default(""),
    /** 说明，最长 2000 字符。 */
    description: z.string().max(2000).default(""),
    /** 端口定义；同一节点内不得出现重复 `portId`。 */
    ports: OperationPortsSchema.default([]),
    /** 允许的尝试次数上限，正整数，缺省 3。 */
    maxAttempts: z.number().int().positive().default(3),
    /** true 表示仅历史兼容用途；新图不得建 legacy-only 节点（TTS、口型）。 */
    legacyOnly: z.boolean().default(false),
    /** 条件表达式，不透明 JSON；null 表示无条件。 */
    when: z.record(z.unknown()).nullable().default(null),
    /** 幂等去重键，见文件头。 */
    requestId: z.string().min(1).max(200),
  })
  .strict();
/** {@link AddOperationInputSchema} 的输入类型（default 字段可省略）。 */
export type AddOperationInput = z.input<typeof AddOperationInputSchema>;

/**
 * 更新一个节点的入参；只写给出的字段，未给的保持原值。
 *
 * 成功后在 `operationNodeRevisions` 里追加一条修订号 +1 的新行，旧修订保留。
 */
export const UpdateOperationInputSchema = z
  .object({
    /** 项目隔离键。 */
    projectId: PlanIdSchema,
    /** 目标工作流。 */
    workflowId: PlanIdSchema,
    /** 目标节点。 */
    operationId: PlanIdSchema,
    /** CAS 期望修订号；必须等于当前最新修订号，否则报 `stale_revision`。 */
    expectedRevision: NonNegativeIntSchema,
    /** 展示名，最长 120 字符。 */
    label: z.string().max(120).optional(),
    /** 说明，最长 2000 字符。 */
    description: z.string().max(2000).optional(),
    /** 端口定义；更新后整组替换，并重新校验唯一性与图连接。 */
    ports: OperationPortsSchema.optional(),
    /** 尝试次数上限，正整数。 */
    maxAttempts: z.number().int().positive().optional(),
    /** true 表示标记为仅历史兼容使用。 */
    legacyOnly: z.boolean().optional(),
    /** 条件表达式；显式给 null 表示清空条件。 */
    when: z.record(z.unknown()).nullable().optional(),
    /** 幂等去重键，见文件头。 */
    requestId: z.string().min(1).max(200),
  })
  .strict();
/** {@link UpdateOperationInputSchema} 的输入类型（可选字段可省略）。 */
export type UpdateOperationInput = z.input<typeof UpdateOperationInputSchema>;

/**
 * 连接两个节点的入参。
 *
 * 建边前先整体重校验图：悬空的源/目标节点按 `reference_unavailable` 报，其他图问题按
 * `invalid_input` 报；已存在的 `edgeId` 只在整条边内容完全一致时复用。
 */
export const LinkOperationsInputSchema = z
  .object({
    /** 项目隔离键。 */
    projectId: PlanIdSchema,
    /** 目标工作流。 */
    workflowId: PlanIdSchema,
    /** 稳定边 id。 */
    edgeId: PlanIdSchema,
    /** 关系类型，取值见 `EDGE_TYPES`；`data` 边参与执行数据流。 */
    type: z.enum(EDGE_TYPES),
    /** 源节点；必须属于同一工作流且未归档。 */
    sourceNodeId: PlanIdSchema,
    /** 源端口；null 表示不指定端口。 */
    sourcePortId: PlanIdSchema.nullable().default(null),
    /** 目标节点；必须属于同一工作流且未归档。 */
    targetNodeId: PlanIdSchema,
    /** 目标端口；null 表示不指定端口。 */
    targetPortId: PlanIdSchema.nullable().default(null),
    /** 条件边的判断条件；null 表示无条件。 */
    condition: OperationEdgeConditionSchema.nullable().default(null),
    /** 展示名，最长 120 字符。 */
    label: z.string().max(120).default(""),
    /** `data` 边接进容量为 n 的输入端口时的排序号，小的在前；参与重复生产者判定。 */
    ordinal: z.number().int().nonnegative().default(0),
    /** 幂等去重键，见文件头。 */
    requestId: z.string().min(1).max(200),
  })
  .strict();
/** {@link LinkOperationsInputSchema} 的输入类型（default 字段可省略）。 */
export type LinkOperationsInput = z.input<typeof LinkOperationsInputSchema>;

/**
 * 归档一个节点的入参。
 *
 * 这里做的是软删除：追加一条 `state: "archived"` 的修订行，仍被边引用的节点拒绝归档。
 */
export const DeleteOperationInputSchema = z
  .object({
    /** 项目隔离键。 */
    projectId: PlanIdSchema,
    /** 目标工作流。 */
    workflowId: PlanIdSchema,
    /** 目标节点。 */
    operationId: PlanIdSchema,
    /** CAS 期望修订号；必须等于当前最新修订号，否则报 `stale_revision`。 */
    expectedRevision: NonNegativeIntSchema,
    /** 幂等去重键，见文件头。 */
    requestId: z.string().min(1).max(200),
  })
  .strict();
/** {@link DeleteOperationInputSchema} 的输入类型。 */
export type DeleteOperationInput = z.input<typeof DeleteOperationInputSchema>;

/** 命令层实际用到的数据库能力；刻意不含删除——本模块只追加修订行，不物理删数据。 */
type QueryDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;

/** 项目存在且未进回收站（`deletedAt === 0`）；项目身份由认证入口建立，这里只校验引用归属。 */
function projectExists(db: QueryDb, projectId: string) {
  return db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.deletedAt, 0)))
    .get();
}
/** 按「工作流 id + 项目」取工作流行；项目不存在或工作流不属于该项目返回 undefined。 */
function workflowRow(db: QueryDb, projectId: string, workflowId: string) {
  if (!projectExists(db, projectId)) return undefined;
  return db
    .select()
    .from(workflowDefinitions)
    .where(
      and(eq(workflowDefinitions.id, workflowId), eq(workflowDefinitions.projectId, projectId)),
    )
    .get();
}
/**
 * 取工作流下每个节点的最新修订行，返回 `operationId → 行` 的映射。
 *
 * 查询按修订号降序扫全部修订，首次出现的 operationId 即最新；已归档行也返回，
 * 由调用方自行过滤（`validateGraph` 过滤 `archived`）。
 */
function latestRows(db: QueryDb, projectId: string, workflowId: string) {
  const rows = db
    .select()
    .from(operationNodeRevisions)
    .where(
      and(
        eq(operationNodeRevisions.projectId, projectId),
        eq(operationNodeRevisions.workflowId, workflowId),
      ),
    )
    .orderBy(desc(operationNodeRevisions.revision))
    .all();
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.operationId)) latest.set(row.operationId, row);
  return latest;
}
/** 把修订行映射成领域节点；解析失败直接抛（库里出现过非法行属于数据事故）。 */
function nodeFromRow(row: typeof operationNodeRevisions.$inferSelect): OperationNode {
  return OperationNodeSchema.parse({
    id: row.operationId,
    revision: row.revision,
    category: row.category,
    kind: row.kind,
    workflowId: row.workflowId,
    label: row.label,
    description: row.description,
    ports: row.ports,
    when: row.when,
    maxAttempts: row.maxAttempts,
    legacyOnly: row.legacyOnly,
  });
}
/** 取工作流全部边并按 schema 解析；边只整条写入，没有修订行。 */
function edgesFor(db: QueryDb, projectId: string, workflowId: string): OperationEdge[] {
  return db
    .select()
    .from(operationEdges)
    .where(and(eq(operationEdges.projectId, projectId), eq(operationEdges.workflowId, workflowId)))
    .all()
    .map((row) =>
      OperationEdgeSchema.parse({
        id: row.id,
        type: row.type,
        sourceNodeId: row.sourceNodeId,
        sourcePortId: row.sourcePortId,
        targetNodeId: row.targetNodeId,
        targetPortId: row.targetPortId,
        condition: row.condition,
        label: row.label,
        ordinal: row.ordinal,
      }),
    );
}
/**
 * 结构相等判定，用于幂等核对。
 *
 * 只比较对象自有键的集合与值，数组按顺序逐项递归；`NaN` 与循环引用不特殊处理，
 * 输入都来自 JSON 形状的 schema 解析结果。
 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aa = a as Record<string, unknown>;
    const bb = b as Record<string, unknown>;
    return (
      Object.keys(aa).length === Object.keys(bb).length &&
      Object.keys(aa).every((k) => Object.hasOwn(bb, k) && same(aa[k], bb[k]))
    );
  }
  return false;
}
/**
 * 推进工作流修订并把状态落回 `draft`。
 *
 * 带 CAS 条件（修订号未变才写），所以并发的第二次写入不会覆盖第一次；调用点都在命令事务内，
 * 且同一命令只调一次，因此当前无需处理 CAS 失败。
 */
function touchWorkflow(db: QueryDb, workflow: typeof workflowDefinitions.$inferSelect) {
  db.update(workflowDefinitions)
    .set({ revision: workflow.revision + 1, updatedAt: Date.now(), state: "draft" })
    .where(
      and(
        eq(workflowDefinitions.id, workflow.id),
        eq(workflowDefinitions.revision, workflow.revision),
      ),
    )
    .run();
}
/**
 * 用库里的最新图校验「加上待写入的节点/边之后」是否合法。
 *
 * `replacement` 用于更新：同 id 覆盖最新修订；`addedEdge` 用于建边：先并入再校验。
 * 归档节点不参与校验；图内 `revision` 固定传 0，因为校验只看节点集合与边。
 * 返回 `validateOperationGraph` 的原始结果，由调用方决定错误码。
 */
function validateGraph(
  db: QueryDb,
  projectId: string,
  workflowId: string,
  replacement?: OperationNode,
  addedEdge?: OperationEdge,
) {
  const rows = latestRows(db, projectId, workflowId);
  const nodes = new Map(
    [...rows.values()]
      .filter((r) => r.state !== "archived")
      .map((r) => [r.operationId, nodeFromRow(r)]),
  );
  if (replacement) nodes.set(replacement.id, replacement);
  const edges = edgesFor(db, projectId, workflowId);
  if (addedEdge) edges.push(addedEdge);
  return validateOperationGraph(
    { workflowId, revision: 0, nodes: [...nodes.keys()], edges },
    nodes,
  );
}
/** 入参或图不合法；`message` 稳定但不给用户看，调用方按 code 分支。 */
function invalid(message: string) {
  return productionError<never>("invalid_input", message);
}

/** 工作流/节点/边在该项目下不存在或不属于该项目，统一按不可引用报，不泄露归属差异。 */
function missing() {
  return productionError<never>(
    "reference_unavailable",
    "workflow or operation not found in project",
  );
}

// ── 命令实现：事务内校验与写入 ──────────────────────────────────────────────────────────

/**
 * 新建或复用工作流定义：事务内先确认项目，再按身份判幂等。
 *
 * 失败语义：项目不存在或已进回收站 → `reference_unavailable`；同一个 `workflowId` 在别的项目下
 * 或内容不同 → `stale_revision`。同项目同内容返回已有定义（`reused: true`），不写库。
 * 副作用：追加一行工作流定义，`revision: 0`、`state: "draft"`。
 */
function createWorkflowCommand(
  db: MarkArtLandDb | DbTransaction,
  input: CreateWorkflowInput,
): ProductionResult<{ workflow: WorkflowDefinitionRevision; reused: boolean }> {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid workflow input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    if (!projectExists(tx, cmd.projectId)) return missing();
    const existing = tx
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, cmd.workflowId))
      .get();
    // 工作流 id 全局唯一：落到别的项目也算「身份被占」，与内容不同同样报冲突，
    // 不泄露另一个项目是否真的在用这个 id。
    if (
      existing &&
      (existing.projectId !== cmd.projectId ||
        !same(
          [existing.label, existing.description, existing.defaultBinding, existing.budget],
          [cmd.label, cmd.description, cmd.defaultBinding, cmd.budget],
        ))
    )
      return productionError("stale_revision", "workflow identity already has different content");
    if (!existing)
      tx.insert(workflowDefinitions)
        .values({
          id: cmd.workflowId,
          projectId: cmd.projectId,
          label: cmd.label,
          description: cmd.description,
          defaultBinding: cmd.defaultBinding,
          budget: cmd.budget,
          revision: 0,
          state: "draft",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
    // 新建后回读一次，返回库里落定的行（revision/state/时间戳以库为准）。
    const row = existing ?? workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!row) return missing();
    return productionOk({
      workflow: {
        id: row.id,
        projectId: row.projectId,
        revision: row.revision,
        label: row.label,
        description: row.description,
        state: row.state as WorkflowDefinitionRevision["state"],
        defaultBinding: row.defaultBinding as DeploymentBinding | null,
        budget: row.budget as WorkflowDefinitionRevision["budget"],
        nodes: [...latestRows(tx, cmd.projectId, cmd.workflowId).values()]
          .filter((r) => r.state !== "archived")
          .map((r) => r.operationId),
      },
      reused: !!existing,
    });
  });
}
/**
 * 添加节点：先校验入参、类别与端口，再在事务里追加一行 `revision: 0` 的节点修订，
 * 并把工作流修订 +1。
 *
 * 失败语义：类别与 kind 不匹配、端口重复、legacy-only 类型未声明 `legacyOnly`、工作流已归档 →
 * `invalid_input`；工作流不在项目里 → `reference_unavailable`；同 `operationId` 已存在但内容
 * 不同、或已归档 → `stale_revision`；同 id 同内容返回已有节点（`reused: true`），不写库。
 */
function addOperationCommand(
  db: MarkArtLandDb | DbTransaction,
  input: AddOperationInput,
): ProductionResult<{ operation: OperationNode; revision: number; reused: boolean }> {
  const parsed = AddOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid operation input");
  const cmd = parsed.data;
  const kindCheck = validateNodeKindCategory(cmd);
  if (!kindCheck.ok) return kindCheck;
  const portCheck = validatePortUniqueness(cmd.ports);
  if (!portCheck.ok) return portCheck;

  // legacy-only 类型（TTS、口型）只许历史导入：调用方显式声明 legacyOnly=true 才放行，
  // 否则新图不得创建。来源见 docs/designs/2026-09-11-原生音画节点制作重塑.md。
  if (cmd.kind && isLegacyOnlyKind(cmd.kind) && !cmd.legacyOnly) {
    return productionError(
      "invalid_input",
      `Operation kind "${cmd.kind}" is restricted to legacy/historical use. New graphs must not create TTS or lipsync nodes. Use native audio+video generation instead.`,
    );
  }

  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const node = OperationNodeSchema.parse({
      id: cmd.operationId,
      revision: 0,
      category: cmd.category,
      kind: cmd.kind,
      workflowId: cmd.workflowId,
      label: cmd.label,
      description: cmd.description,
      ports: cmd.ports,
      maxAttempts: cmd.maxAttempts,
      legacyOnly: cmd.legacyOnly,
      when: cmd.when,
    });
    const existing = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (existing) {
      const old = nodeFromRow(existing);
      // 比对时把 revision 归零：新建入参没有 revision，只比身份内容。
      if (existing.state === "archived" || !same({ ...old, revision: 0 }, node))
        return productionError(
          "stale_revision",
          "operation identity already has different content",
        );
      return productionOk({ operation: old, revision: old.revision, reused: true });
    }
    tx.insert(operationNodeRevisions)
      .values({
        id: newId("onr"),
        operationId: cmd.operationId,
        workflowId: cmd.workflowId,
        projectId: cmd.projectId,
        revision: 0,
        category: cmd.category,
        kind: cmd.kind,
        label: cmd.label,
        description: cmd.description,
        ports: cmd.ports,
        maxAttempts: cmd.maxAttempts,
        legacyOnly: cmd.legacyOnly,
        when: cmd.when,
        state: "draft",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operation: node, revision: 0, reused: false });
  });
}
/**
 * 更新节点：按 `expectedRevision` 做 CAS，成功则追加一行修订号 +1 的新修订，旧修订保留。
 *
 * 顺序固定：取工作流与最新修订 → 比对修订号 → 合并补丁 → 端口唯一性 → 整图校验，
 * 全部通过才写库。失败语义：修订号不匹配 → `stale_revision`；工作流或节点已归档、
 * 端口或图校验不过 → `invalid_input`；工作流或节点找不到 → `reference_unavailable`。
 */
function updateOperationCommand(
  db: MarkArtLandDb | DbTransaction,
  input: UpdateOperationInput,
): ProductionResult<{ operation: OperationNode; revision: number }> {
  const parsed = UpdateOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid operation update");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const row = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (!row) return missing();
    if (row.state === "archived") return invalid("operation is archived");
    // 修订号即并发令牌：最新修订行的 revision 必须与调用方看到的一致，否则有人先改过。
    if (row.revision !== cmd.expectedRevision)
      return productionError("stale_revision", "operation revision changed");
    const node = nodeFromRow(row);
    // `when` 单独判定：undefined 表示没给（保持原值），显式 null 表示清空条件。
    const merged = {
      ...node,
      revision: row.revision + 1,
      label: cmd.label ?? node.label,
      description: cmd.description ?? node.description,
      ports: cmd.ports ?? node.ports,
      maxAttempts: cmd.maxAttempts ?? node.maxAttempts,
      legacyOnly: cmd.legacyOnly ?? node.legacyOnly,
      when: cmd.when === undefined ? node.when : cmd.when,
    };
    const check = validatePortUniqueness(merged.ports);
    if (!check.ok) return check;
    // 端口可能被删改，连着边一起重验；失败只回错误码列表，不回整图。
    const graph = validateGraph(tx, cmd.projectId, cmd.workflowId, merged);
    if (!graph.valid) return invalid(graph.issues.map((i) => i.code).join(","));
    // 新修订行复制旧行全部字段再覆盖可变字段：kind/category 等身份字段不随更新变化。
    tx.insert(operationNodeRevisions)
      .values({
        ...row,
        id: newId("onr"),
        revision: merged.revision,
        label: merged.label,
        description: merged.description,
        ports: merged.ports,
        maxAttempts: merged.maxAttempts,
        when: merged.when,
        state: "draft",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operation: merged, revision: merged.revision });
  });
}
/**
 * 建边：先按 `edgeId` 判重，再把待写边并入最新图做整图校验，通过后写一行边并推进工作流修订。
 *
 * 失败语义：两端节点悬空 → `reference_unavailable`（不让调用方从错误码分辨「节点不存在」与
 * 「不在本项目」）；其他图问题（重复生产者、类别不允许、环等）→ `invalid_input`；
 * 同 `edgeId` 已在别的项目/工作流下 → `reference_unavailable`，同处但内容不同 → `stale_revision`。
 * 已存在的同内容边原样返回，不重复写。边的 `revision` 取工作流推进后的修订号。
 */
function linkOperationsCommand(
  db: MarkArtLandDb | DbTransaction,
  input: LinkOperationsInput,
): ProductionResult<{ edge: OperationEdge }> {
  const parsed = LinkOperationsInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid edge input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const edge = OperationEdgeSchema.parse({
      id: cmd.edgeId,
      type: cmd.type,
      sourceNodeId: cmd.sourceNodeId,
      sourcePortId: cmd.sourcePortId,
      targetNodeId: cmd.targetNodeId,
      targetPortId: cmd.targetPortId,
      condition: cmd.condition,
      label: cmd.label,
      ordinal: cmd.ordinal,
    });
    const existing = tx
      .select()
      .from(operationEdges)
      .where(eq(operationEdges.id, cmd.edgeId))
      .get();
    if (existing) {
      // 边 id 全局唯一：跨项目/跨工作流的重用按「不可引用」处理，不回显它属于谁。
      if (existing.workflowId !== cmd.workflowId || existing.projectId !== cmd.projectId)
        return missing();
      const prior = edgesFor(tx, cmd.projectId, cmd.workflowId).find((e) => e.id === cmd.edgeId);
      if (!same(prior, edge))
        return productionError("stale_revision", "edge identity already has different content");
      return productionOk({ edge });
    }
    const validation = validateGraph(tx, cmd.projectId, cmd.workflowId, undefined, edge);
    // 悬空节点是引用问题，其余（重复生产者、类型不符等）是入参问题，错误码要分开。
    if (!validation.valid)
      return validation.issues.some(
        (i) => i.code === "dangling_source" || i.code === "dangling_target",
      )
        ? missing()
        : invalid(validation.issues.map((i) => i.code).join(","));
    tx.insert(operationEdges)
      .values({
        ...edge,
        workflowId: cmd.workflowId,
        projectId: cmd.projectId,
        revision: workflow.revision + 1,
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ edge });
  });
}
/**
 * 归档节点（软删除）：按 `expectedRevision` 做 CAS，追加一行 `state: "archived"` 的新修订。
 *
 * 顺序固定：先比修订号，再看是否已归档，最后查边引用。重复执行同一归档返回成功且不写新行；
 * 仍被边引用的节点拒绝归档（`invalid_input`），先删边再归档。
 */
function deleteOperationCommand(
  db: MarkArtLandDb | DbTransaction,
  input: DeleteOperationInput,
): ProductionResult<{ operationId: string; revision: number }> {
  const parsed = DeleteOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid archive input");
  const cmd = parsed.data;
  return db.transaction((tx) => {
    const workflow = workflowRow(tx, cmd.projectId, cmd.workflowId);
    if (!workflow) return missing();
    if (workflow.state === "archived") return invalid("workflow is archived");
    const row = latestRows(tx, cmd.projectId, cmd.workflowId).get(cmd.operationId);
    if (!row) return missing();
    // 先比修订号再判已归档：归档过的节点用旧修订号重试会得到 `stale_revision`，
    // 用当前修订号重试才走下面的幂等成功分支。
    if (row.revision !== cmd.expectedRevision)
      return productionError("stale_revision", "operation revision changed");
    if (row.state === "archived")
      return productionOk({ operationId: cmd.operationId, revision: row.revision });
    // 归档不删边：节点还被任何边引用就拒绝，避免图里留下指向空节点的边。
    if (
      edgesFor(tx, cmd.projectId, cmd.workflowId).some(
        (e) => e.sourceNodeId === cmd.operationId || e.targetNodeId === cmd.operationId,
      )
    )
      return invalid("operation is referenced by edges");
    tx.insert(operationNodeRevisions)
      .values({
        ...row,
        id: newId("onr"),
        revision: row.revision + 1,
        state: "archived",
        createdAt: Date.now(),
      })
      .run();
    touchWorkflow(tx, workflow);
    return productionOk({ operationId: cmd.operationId, revision: row.revision + 1 });
  });
}

/**
 * 幂等回执包装：按「项目 + requestId」查回执，命中就返回首次结果，否则执行命令并记回执。
 *
 * 入参先规范化（对象键递归排序）再算 sha256，键顺序不影响判定。同一 `requestId` 换了命令或
 * 入参报 `stale_revision`，不会重复执行；失败的调用不写回执，可用同一 `requestId` 重试。
 * 查回执、执行命令、写回执都在同一个事务里。
 */
function withReceipt<T>(
  db: MarkArtLandDb | DbTransaction,
  command: string,
  input: { projectId: string; requestId: string },
  execute: (db: MarkArtLandDb | DbTransaction) => ProductionResult<T>,
): ProductionResult<T> {
  /** 递归按键名排序，让同一份入参的不同键序得到同一个哈希。 */
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, stable(v)]),
          )
        : value;
  const requestHash = createHash("sha256")
    .update(JSON.stringify(stable(input)))
    .digest("hex");
  return db.transaction((tx) => {
    const receipt = tx
      .select()
      .from(operationCommandReceipts)
      .where(
        and(
          eq(operationCommandReceipts.projectId, input.projectId),
          eq(operationCommandReceipts.requestId, input.requestId),
        ),
      )
      .get();
    if (receipt) {
      if (receipt.command !== command || receipt.requestHash !== requestHash)
        return productionError(
          "stale_revision",
          "requestId already used for different command input",
        );
      // 重放：直接回放首次结果，不再执行命令，也不校验当前库状态。
      return receipt.result as ProductionResult<T>;
    }
    const result = execute(tx);
    // 只给成功结果留回执：失败多为暂时性问题（或调用方参数错误），应允许同 requestId 重试。
    if (result.ok)
      tx.insert(operationCommandReceipts)
        .values({
          projectId: input.projectId,
          requestId: input.requestId,
          command,
          requestHash,
          result,
          createdAt: Date.now(),
        })
        .run();
    return result;
  });
}

// ── 导出命令：对外唯一入口 ────────────────────────────────────────────────────────────

/**
 * 新建工作流定义的入口：先解析入参，再交给 {@link createWorkflowCommand} 幂等执行。
 *
 * 入参不合法返回 `invalid_input`；归属、CAS 与复用的判定见被调用命令。
 */
export function createWorkflow(
  db: MarkArtLandDb,
  input: CreateWorkflowInput,
): ReturnType<typeof createWorkflowCommand> {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid createWorkflow input");
  return withReceipt(db, "createWorkflow", parsed.data, (tx) =>
    createWorkflowCommand(tx, parsed.data),
  );
}

/**
 * 添加节点的入口：先解析入参，再交给 {@link addOperationCommand} 幂等执行。
 * 入参不合法返回 `invalid_input`。
 */
export function addOperation(
  db: MarkArtLandDb,
  input: AddOperationInput,
): ReturnType<typeof addOperationCommand> {
  const parsed = AddOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid addOperation input");
  return withReceipt(db, "addOperation", parsed.data, (tx) => addOperationCommand(tx, parsed.data));
}

/**
 * 更新节点的入口：先解析入参，再交给 {@link updateOperationCommand}；修订号 CAS 语义见该命令。
 */
export function updateOperation(
  db: MarkArtLandDb,
  input: UpdateOperationInput,
): ReturnType<typeof updateOperationCommand> {
  const parsed = UpdateOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid updateOperation input");
  return withReceipt(db, "updateOperation", parsed.data, (tx) =>
    updateOperationCommand(tx, parsed.data),
  );
}

/**
 * 连接节点的入口：先解析入参，再交给 {@link linkOperationsCommand}；整图校验与错误码见该命令。
 */
export function linkOperations(
  db: MarkArtLandDb,
  input: LinkOperationsInput,
): ReturnType<typeof linkOperationsCommand> {
  const parsed = LinkOperationsInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid linkOperations input");
  return withReceipt(db, "linkOperations", parsed.data, (tx) =>
    linkOperationsCommand(tx, parsed.data),
  );
}

/**
 * 归档节点的入口：先解析入参，再交给 {@link deleteOperationCommand}；修订号 CAS 与边引用检查见该命令。
 */
export function deleteOperation(
  db: MarkArtLandDb,
  input: DeleteOperationInput,
): ReturnType<typeof deleteOperationCommand> {
  const parsed = DeleteOperationInputSchema.safeParse(input);
  if (!parsed.success) return invalid("invalid deleteOperation input");
  return withReceipt(db, "deleteOperation", parsed.data, (tx) =>
    deleteOperationCommand(tx, parsed.data),
  );
}
