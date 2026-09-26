/**
 * 删除一条 provider 连接前查引用：还有东西指着这条定义或凭证时不允许删。
 *
 * 数据通道：`DELETE /api/me/providers/[providerId]` 与系统层 provider 路由 → 本模块汇总引用 →
 * 有引用就返回 409 和可跳转的引用摘要，没有才继续删除。
 * 四类被保护的引用：所有者保存的默认模型、项目模型绑定、还可能跑的生成任务、只有该凭证才能寻址的
 * 外部文件引用。被删时各自留下静默故障——任务永远卡住、默认模型解析不到、已上传文件取不回来。
 * 边界：本模块只读不写，不级联删任务，也不改默认模型指向；清引用要去引用自己的 owner 那里做。
 * 隔离：`ownerId` 为 null 表示系统层凭证，只统计 `userId IS NULL` 的配置行（D-024）。
 * @see docs/designs/2026-09-21-api-connections-design.md（D-006）
 */
import {
  type MarkArtLandDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  providerFileReferences,
  tasks,
} from "@markartland/db";
import { ACTIVE_GENERATION_STATES } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";

/** 被保护的引用类别：默认模型 / 项目或全局绑定 / 活动任务 / 外部文件。 */
export type ProviderReferenceKind =
  | "default_model"
  | "project_binding"
  | "active_task"
  | "external_file";

/** 一条挡着删除的引用：类别、可读标签、跳转位置与稳定 id。 */
export interface ProviderReference {
  kind: ProviderReferenceKind;
  /** 给人看的标签（项目名、任务类型、文件名……），绝不放凭证。 */
  label: string;
  /** 用户去清这条引用的位置；null = 没有可跳转的页面（外部文件）。 */
  href: string | null;
  /** 稳定机器 id（项目 id、任务 id、绑定槽位、默认模型的 kind）。 */
  id: string;
  /** 引用落在哪一层：`user` = 该用户的连接/项目，`system` = 系统层凭证。 */
  scope: "user" | "system";
}

/** 某条连接的全部引用；`references` 为空才允许删除。 */
export interface ProviderReferenceSummary {
  providerId: string;
  references: ProviderReference[];
}

/**
 * 哪些任务状态算「还可能跑」：只有分发得动的状态才计入。scheduler 会捡 `pending` 行，重启恢复会把
 * 还在跑的活儿取消掉；`failed` 是终态，不会自己恢复。失败任务唯一的重跑途径是用户点重试，而文本类
 * 重试按当前默认模型重新解析（`retryTaskWithCurrentModel`），不再用那个冻结引用；所以把 `failed`
 * 算进来会因一个用户清不掉的墓碑永远挡住删除（没有删除任务的入口）。
 */
const REFERENCING_TASK_STATES = new Set<string>([...ACTIVE_GENERATION_STATES, "pending", "paused"]);

/** 原生 SQL 读 `settings` 回来的一行；`value` 是 JSON 文本。 */
interface SettingsRow {
  key: string;
  value: string;
}

/**
 * 读用户保存的默认模型行：`settings` 里 key 为 `personal_model_defaults:<userId>` 的 JSON。
 *
 * 直接读库是为了不依赖 `personalModels.ts` 的写入路径，同时看到全部 kind 的默认值——包括本次要删的
 * 不是的那个 kind。没有这一行返回 `undefined`。
 */
function readPersonalDefaults(db: MarkArtLandDb, userId: string): SettingsRow | undefined {
  return db.$client
    .prepare("SELECT key, value FROM settings WHERE key = ?")
    .get(`personal_model_defaults:${userId}`) as SettingsRow | undefined;
}

/**
 * 汇总某个 owner 对 `providerId` 的全部引用，供删除前判断。
 *
 * `ownerId` 为 null 时按系统层统计；个人默认模型与任务两段只在 ownerId 非 null 时查。
 * 只读，不抛业务错误：任务/绑定/文件三类各自按 providerId 与 owner 归属匹配，返回空数组表示可以删。
 */
export function providerReferencesForConnection(
  db: MarkArtLandDb,
  input: { ownerId: string | null; providerId: string },
): ProviderReferenceSummary {
  const references: ProviderReference[] = [];
  const { ownerId, providerId } = input;

  // 1. 该 owner 存过的默认模型。任何 kind 命中都算引用：用户保存过就说明还指望它解析。
  if (ownerId) {
    const row = readPersonalDefaults(db, ownerId);
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as Record<string, { providerId?: string }>;
        for (const [kind, entry] of Object.entries(parsed)) {
          if (entry?.providerId !== providerId) continue;
          references.push({
            kind: "default_model",
            id: kind,
            label: kind,
            href: "/settings?section=connections",
            scope: "user",
          });
        }
      } catch {
        // 默认值 JSON 坏了就当作没有引用：写入路径下次保存时会重写成合法 JSON。
      }
    }
  }

  // 2. 全局绑定，以及老库遗留的项目级绑定。绑定的 href 指回项目页或设置页。
  //    隔离：绑定表没有 owner 列，本段只按 providerId 过滤，`projectId` 非空的历史行同样计入。
  const bindings = db
    .select({
      id: modelBindings.id,
      projectId: modelBindings.projectId,
      kind: modelBindings.kind,
      slot: modelBindings.slot,
      modelName: modelBindings.modelName,
    })
    .from(modelBindings)
    .where(eq(modelBindings.providerId, providerId))
    .all();
  for (const binding of bindings) {
    references.push({
      kind: "project_binding",
      id: binding.id,
      label: `${binding.kind}/${binding.slot}`,
      href: binding.projectId ? `/p/${binding.projectId}` : "/settings?section=connections",
      scope: binding.projectId ? "user" : "system",
    });
  }

  // 3. 冻结模型引用指到这个 provider 的活动/可恢复任务。
  //    任务的 model 是 `provider::model`，也存在裸模型名，所以按前缀匹配而不是等值。
  //    隔离：本段扫全部任务行，没有按项目归属过滤——内置 providerId 会把他人项目的任务一并计入。
  if (ownerId) {
    const rows = db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        type: tasks.type,
        state: tasks.state,
        model: tasks.model,
      })
      .from(tasks)
      .all();
    for (const row of rows) {
      if (!REFERENCING_TASK_STATES.has(row.state)) continue;
      if (!taskReferencesProvider(row.model, providerId)) continue;
      references.push({
        kind: "active_task",
        id: row.id,
        label: row.type,
        href: `/p/${row.projectId}/tasks`,
        scope: "user",
      });
    }
  }

  // 4. 用这份凭证上传过的外部文件。先定位 owner 自己的 provider_configs 行，再只看 ready 的引用——
  //    上传中/失败/中断的行没有可寻址的远端文件，不算引用。
  const configId = db
    .select({ id: providerConfigs.id })
    .from(providerConfigs)
    .where(
      and(
        eq(providerConfigs.providerId, providerId),
        ownerId ? eq(providerConfigs.userId, ownerId) : isNull(providerConfigs.userId),
      ),
    )
    .get();
  if (configId) {
    const files = db
      .select({ id: providerFileReferences.id, filename: providerFileReferences.filename })
      .from(providerFileReferences)
      .where(
        and(
          eq(providerFileReferences.configId, configId.id),
          eq(providerFileReferences.state, "ready"),
        ),
      )
      .all();
    for (const file of files) {
      references.push({
        kind: "external_file",
        id: file.id,
        label: file.filename ?? file.id,
        href: null,
        scope: "user",
      });
    }
  }

  return { providerId, references };
}

/** 三种写法都算引用：`provider::model`、`provider:workflow`（ComfyUI）与裸的 provider 名。 */
function taskReferencesProvider(model: string | null, providerId: string): boolean {
  if (!model) return false;
  if (model === providerId) return true;
  return model.startsWith(`${providerId}::`) || model.startsWith(`${providerId}:`);
}

/**
 * 这个 id 是不是用户自建定义。删除路由用它区分两种动作：清掉内置 provider 的个人连接，还是删掉
 * 自己建的定义。只按 id 查，不校验归属——调用方已经限定在自己的 scope 内。
 */
export function isPersonalProviderId(db: MarkArtLandDb, providerId: string): boolean {
  return Boolean(
    db
      .select({ id: personalProviderDefinitions.id })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, providerId))
      .get(),
  );
}
