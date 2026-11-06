/**
 * 文档类工作区与脚本剧集的命令入口：保存当前的正文与结构化内容，以及删除工作区。
 *
 * 数据通道：workspaces / episodes / canvas 路由与 agent 工具 → 本模块 → `scriptWorkspaces`、
 * `scriptEpisodes`、`episodeProductionWorkspaces`；覆盖写之前把旧内容追加进 `versionSnapshots`。
 * 边界：本模块不做鉴权，也不校验当前登录用户；调用方必须先把已授权项目写进 `context.projectId`。
 * 不变量：
 *   1. 保存已存在的文档必须带 `expectedVersion`，与库中版本不一致就失败，不做隐式覆盖；
 *   2. `version` 只在内容真正变化时 +1，内容与 `structured` 都没变时按幂等复用返回，不写快照；
 *   3. 版本快照记录被覆盖的那一版（旧 `version`），旧内容为空的行不写快照。
 * 同构：单集修订头由 `episodeRevisionCommands` 维护，本模块只存工作区与剧集正文的当前值。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `scriptWorkspaces` / `scriptEpisodes` / `episodeProductionWorkspaces` / `versionSnapshots`
 * 的命令 owner，注释里不得出现调用形态的表写入。
 */
import {
  type DbTransaction,
  type MuvkaDb,
  episodeProductionWorkspaces,
  projects,
  scriptEpisodes,
  scriptWorkspaces,
  versionSnapshots,
} from "@muvka/db";
import { newId, now, projectChange } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { canonicalizeMentionFields, mentionIssueDetails } from "../assetMentionCatalog";
import { skeletonSourceLockError } from "../skeletonSourceLock";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import {
  applyEpisodeContinuityDefaults,
  resolveEpisodeContinuityDefaults,
} from "./scriptEpisodeCommands";

/** 保存工作区的输入。 */
interface SaveWorkspaceInput {
  /** 工作区类型；在同一个项目（或同一剧集）内与归属键一起唯一。 */
  kind: string;
  content: string;
  /** 结构化内容；`undefined` 表示不覆盖库中已有值。 */
  structured?: Record<string, unknown>;
  /** 写入版本快照的备注，空串存入。 */
  note?: string;
}

/** 保存脚本剧集的输入。 */
interface SaveScriptEpisodeInput {
  /** 已有剧集 id；缺省表示新建。新建时也允许指定 id，供导入/恢复路径沿用原 id。 */
  id?: string;
  /** 剧集序号，从 1 开始的整数。 */
  episode: number;
  name: string;
  content: string;
  /** 结构化内容；`undefined` 表示不覆盖库中已有值。 */
  structured?: Record<string, unknown>;
  /** 写入版本快照的备注，空串存入。 */
  note?: string;
}

/** 单集制作工作区的保存输入：在通用工作区输入上补一个所属剧集 id。 */
interface SaveEpisodeWorkspaceInput extends SaveWorkspaceInput {
  scriptEpisodeId: string;
}

/** 取 `context.projectId`；空白时返回 `invalid_input` 失败（不是 null，调用方可直接透传）。 */
function projectIdFrom(context: OperationContext): string | DomainFailure {
  const projectId = context.projectId?.trim();
  return projectId || domainFailure("invalid_input", "projectId is required", { retryable: false });
}

/** 版本冲突失败；`retryable: true`，`details.currentVersion` 是库中当前版本，供调用方刷新后重试。 */
function versionConflict(currentVersion: number): DomainFailure {
  return domainFailure("version_conflict", "The document changed after it was loaded", {
    retryable: true,
    details: { currentVersion },
  });
}

/** 校验已存在文档的 `expectedVersion`：缺失按 `invalid_input`，不一致按 `version_conflict`；返回 null 表示放行。 */
function invalidExistingVersion(
  context: OperationContext,
  currentVersion: number,
): DomainFailure | null {
  if (context.expectedVersion === undefined) {
    return domainFailure("invalid_input", "expectedVersion is required for an existing document", {
      retryable: false,
      details: { currentVersion },
    });
  }
  return context.expectedVersion === currentVersion ? null : versionConflict(currentVersion);
}

/** `next` 为 `undefined` 视为不改动，直接算一致；否则按 JSON 序列化比较（键序敏感）。 */
function sameStructured(
  current: Record<string, unknown>,
  next: Record<string, unknown> | undefined,
): boolean {
  return next === undefined || JSON.stringify(current) === JSON.stringify(next);
}

/**
 * 写入边界：正文里的 `@[asset:名称]` 规范为 `@[asset:id]`，只改 token。
 * 残留的未解析 / 歧义名称不阻断保存，随结果的 `details.mentionIssues` 带出。
 */
function withCanonicalContent<T extends { content: string }>(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  raw: T,
): { input: T; details: ReturnType<typeof mentionIssueDetails> } {
  const mention = canonicalizeMentionFields(db, projectId, { content: raw.content });
  return {
    input: { ...raw, content: mention.fields.content ?? raw.content },
    details: mentionIssueDetails(mention.issues),
  };
}

/**
 * 追加一条版本记录（`version_snapshots` 只追加）：文档覆盖前的旧内容、集级修订之外的批次记录都经这里写入。
 * `snapshot` 序列化为 JSON；调用方在自己的事务里调用，记录随事务一起提交或回滚。返回记录 id。
 */
export function appendVersionRecord(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  input: {
    objectKind: string;
    objectId: string;
    version: number;
    snapshot: unknown;
    note?: string;
    createdAt?: number;
  },
): string {
  const id = newId("ver");
  db.insert(versionSnapshots)
    .values({
      id,
      projectId,
      objectKind: input.objectKind,
      objectId: input.objectId,
      version: input.version,
      snapshot: JSON.stringify(input.snapshot),
      note: input.note ?? "",
      createdAt: input.createdAt ?? now(),
    })
    .run();
  return id;
}

/** 项目是否存在；不存在时命令层返回 `not_found`，避免往已删除项目里写文档。 */
function projectExists(db: MuvkaDb | DbTransaction, projectId: string): boolean {
  return Boolean(
    db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get(),
  );
}

/**
 * 保存项目级脚本工作区（按 `kind` 唯一）。
 *
 * 首次保存插入 `version = 0` 的行；已存在时要求 `expectedVersion` 与库中版本一致，否则 `version_conflict`。
 * 内容与 `structured` 都没变化时按幂等复用返回，不递增版本也不写快照。
 * 更新在事务内用「id + 旧 version」做 compare-and-set，并在覆盖前把旧内容追加进 `versionSnapshots`；
 * 并发改同一行时只有一个成功，另一个拿到 `version_conflict`。
 */
export function saveScriptWorkspace(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  rawInput: SaveWorkspaceInput,
): DomainResult<typeof scriptWorkspaces.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const { input, details } = withCanonicalContent(db, projectId, rawInput);
  if (!input.kind.trim()) return domainFailure("invalid_input", "workspace kind is required");
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  // 骨架工作区内容是生成中任务的 contentHash 检查点；生成期间只允许 worker（骨架任务本身）写。
  if (
    input.kind === "skeleton" &&
    (context.actor === "user" || context.actor === "agent") &&
    skeletonSourceLockError(db, projectId)
  )
    return domainFailure(
      "skeleton_source_locked",
      "Skeleton generation is running; workspace is locked",
    );
  const current = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, input.kind)))
    .get();

  if (!current) {
    const row = {
      id: newId("sws"),
      projectId,
      kind: input.kind,
      content: input.content,
      structured: input.structured ?? {},
      version: 0,
      updatedAt: now(),
    };
    db.insert(scriptWorkspaces).values(row).run();
    return domainSuccess(
      row,
      [projectChange("script_workspace", { projectId, workspaceKind: input.kind })],
      {
        version: 0,
        details,
      },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (current.content === input.content && sameStructured(current.structured, input.structured)) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(scriptWorkspaces)
      .set({
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(
        and(eq(scriptWorkspaces.id, current.id), eq(scriptWorkspaces.version, current.version)),
      )
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      appendVersionRecord(tx, projectId, {
        objectKind: `workspace:${input.kind}`,
        objectId: current.id,
        version: current.version,
        snapshot: { content: current.content, structured: current.structured },
        note: input.note,
        createdAt: updatedAt,
      });
    }
    const value = tx
      .select()
      .from(scriptWorkspaces)
      .where(eq(scriptWorkspaces.id, current.id))
      .get();
    if (!value) throw new Error("Script workspace disappeared after update");
    return domainSuccess(
      value,
      [projectChange("script_workspace", { projectId, workspaceKind: input.kind })],
      { version: value.version, details },
    );
  });
}

/**
 * 保存脚本剧集；`input.id` 缺省表示新建（显式给 id 时沿用该 id，供导入/恢复路径使用）。
 *
 * 新建行按项目场景（`projectType`）的连续性默认值初始化，而不是 schema 默认值（见
 * {@link resolveEpisodeContinuityDefaults}）；更新分支不碰这两个字段，既有行的连续性设置不会被这里改写。
 * 已存在的剧集保存规则与 {@link saveScriptWorkspace} 相同：必须带 `expectedVersion`、未变化则幂等复用、
 * 覆盖前写 `versionSnapshots`。`input.id` 指向的行若不属于本项目，返回 `not_found`。
 */
export function saveScriptEpisode(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  rawInput: SaveScriptEpisodeInput,
): DomainResult<typeof scriptEpisodes.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const { input, details } = withCanonicalContent(db, projectId, rawInput);
  if (!Number.isInteger(input.episode) || input.episode < 1) {
    return domainFailure("invalid_input", "episode must be a positive integer");
  }
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const current = input.id
    ? db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, input.id)).get()
    : undefined;
  if (current && current.projectId !== projectId)
    return domainFailure("not_found", "Episode not found");

  if (!current) {
    // 新建剧集继承所属项目场景（`projectType`）的连续性设置，而不是 schema 默认值。
    // 保存输入不带连续性字段，所以这里总是场景默认值生效；下面的更新分支不会改写既有行。
    const continuity = applyEpisodeContinuityDefaults(
      {},
      resolveEpisodeContinuityDefaults(db, projectId),
    );
    const row = {
      id: input.id ?? newId("sep"),
      projectId,
      episode: input.episode,
      name: input.name,
      content: input.content,
      structured: input.structured ?? {},
      extractState: "idle",
      errorReason: null,
      continuityPolicy: continuity.policy,
      continuityEnforcement: continuity.enforcement,
      version: 0,
      createdAt: now(),
      updatedAt: now(),
    };
    db.insert(scriptEpisodes).values(row).run();
    const value = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, row.id)).get();
    if (!value) throw new Error("Script episode disappeared after create");
    return domainSuccess(
      value,
      [projectChange("script_episodes", { projectId, objectId: row.id })],
      {
        version: 0,
        details,
      },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (
    current.episode === input.episode &&
    current.name === input.name &&
    current.content === input.content &&
    sameStructured(current.structured, input.structured)
  ) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(scriptEpisodes)
      .set({
        episode: input.episode,
        name: input.name,
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(and(eq(scriptEpisodes.id, current.id), eq(scriptEpisodes.version, current.version)))
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      appendVersionRecord(tx, projectId, {
        objectKind: "script_episode",
        objectId: current.id,
        version: current.version,
        snapshot: { name: current.name, content: current.content },
        note: input.note,
        createdAt: updatedAt,
      });
    }
    const value = tx.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, current.id)).get();
    if (!value) throw new Error("Script episode disappeared after update");
    return domainSuccess(
      value,
      [projectChange("script_episodes", { projectId, objectId: value.id })],
      {
        version: value.version,
        details,
      },
    );
  });
}

/**
 * 保存单集制作工作区（按「剧集 + `kind`」唯一）。
 *
 * 版本与快照规则同 {@link saveScriptWorkspace}；写之前先确认剧集属于本项目，
 * 剧集不在当前项目时返回 `not_found`，避免跨项目写工作区。
 */
export function saveEpisodeWorkspace(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  rawInput: SaveEpisodeWorkspaceInput,
): DomainResult<typeof episodeProductionWorkspaces.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  const { input, details } = withCanonicalContent(db, projectId, rawInput);
  if (!input.kind.trim()) return domainFailure("invalid_input", "workspace kind is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(
      and(eq(scriptEpisodes.id, input.scriptEpisodeId), eq(scriptEpisodes.projectId, projectId)),
    )
    .get();
  if (!episode) return domainFailure("not_found", "Episode not found");
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, input.scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, input.kind),
      ),
    )
    .get();

  if (!current) {
    const row = {
      id: newId("epw"),
      projectId,
      scriptEpisodeId: input.scriptEpisodeId,
      kind: input.kind,
      content: input.content,
      structured: input.structured ?? {},
      version: 0,
      updatedAt: now(),
    };
    db.insert(episodeProductionWorkspaces).values(row).run();
    return domainSuccess(
      row,
      [
        projectChange("episode_workspace", {
          projectId,
          scriptEpisodeId: input.scriptEpisodeId,
          workspaceKind: input.kind,
        }),
      ],
      { version: 0, details },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (current.content === input.content && sameStructured(current.structured, input.structured)) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(episodeProductionWorkspaces)
      .set({
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(
        and(
          eq(episodeProductionWorkspaces.id, current.id),
          eq(episodeProductionWorkspaces.version, current.version),
        ),
      )
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      appendVersionRecord(tx, projectId, {
        objectKind: `episode_workspace:${input.kind}`,
        objectId: current.id,
        version: current.version,
        snapshot: { content: current.content, structured: current.structured },
        note: input.note,
        createdAt: updatedAt,
      });
    }
    const value = tx
      .select()
      .from(episodeProductionWorkspaces)
      .where(eq(episodeProductionWorkspaces.id, current.id))
      .get();
    if (!value) throw new Error("Episode workspace disappeared after update");
    return domainSuccess(
      value,
      [
        projectChange("episode_workspace", {
          projectId,
          scriptEpisodeId: input.scriptEpisodeId,
          workspaceKind: input.kind,
        }),
      ],
      { version: value.version, details },
    );
  });
}

/** 删除项目下的脚本工作区；给了 `kind` 只删该类型。返回删除行数，不做版本校验也不写快照。 */
export function deleteScriptWorkspaces(db: MuvkaDb, context: OperationContext, kind?: string) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const where = kind
    ? and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind))
    : eq(scriptWorkspaces.projectId, projectId);
  return domainSuccess({ count: db.delete(scriptWorkspaces).where(where).run().changes }, [
    projectChange("script_workspace", { projectId, ...(kind ? { workspaceKind: kind } : {}) }),
  ]);
}

/** 删除某剧集下的制作工作区；给了 `kind` 只删该类型。返回删除行数，不做版本校验也不写快照。 */
export function deleteEpisodeWorkspaces(
  db: MuvkaDb,
  context: OperationContext,
  scriptEpisodeId: string,
  kind?: string,
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const where = kind
    ? and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      )
    : and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
      );
  return domainSuccess(
    { count: db.delete(episodeProductionWorkspaces).where(where).run().changes },
    [
      projectChange("episode_workspace", {
        projectId,
        scriptEpisodeId,
        ...(kind ? { workspaceKind: kind } : {}),
      }),
    ],
  );
}
