/**
 * 私人或项目创作资源的归属契约，供持久化记录和客户端选择共享校验。
 * scope id 只标识资源，授权仍由服务端按 owner 与项目成员关系判断。
 */
import { z } from "zod";

// 所有归属 id 在进入契约前去除首尾空白，并拒绝空值。
const NonEmptyIdSchema = z.string().trim().min(1);

/** 创作归属范围类别。 */
export const CreationScopeKindSchema = z.enum(["private", "project"]);
/** 区分用户私人空间与项目空间的归属标记。 */
export type CreationScopeKind = z.infer<typeof CreationScopeKindSchema>;

const CreationScopeBaseSchema = z.object({
  id: NonEmptyIdSchema,
  ownerUserId: NonEmptyIdSchema,
  createdAt: z.number().int().nonnegative(),
});

/** 私人范围要求 projectId 为 null，所有者由 ownerUserId 唯一确定。 */
export const PrivateCreationScopeSchema = CreationScopeBaseSchema.extend({
  kind: z.literal("private"),
  projectId: z.null(),
}).strict();
/** 私人资源的归属记录；ownerUserId 是唯一所有者，且不挂接项目。 */
export type PrivateCreationScope = z.infer<typeof PrivateCreationScopeSchema>;

/** 项目范围要求 projectId 非空，所有者仍由 ownerUserId 标记。 */
export const ProjectCreationScopeSchema = CreationScopeBaseSchema.extend({
  kind: z.literal("project"),
  projectId: NonEmptyIdSchema,
}).strict();
/** 项目资源的归属记录；ownerUserId 记录所有者，projectId 指向所属项目。 */
export type ProjectCreationScope = z.infer<typeof ProjectCreationScopeSchema>;

/** 合并私人与项目两种持久结构，并按 kind 校验各自的 projectId 约束。 */
export const CreationScopeSchema = z.discriminatedUnion("kind", [
  PrivateCreationScopeSchema,
  ProjectCreationScopeSchema,
]);
/** 通过结构校验的归属记录；服务端仍须按用户身份和项目成员关系授权。 */
export type CreationScope = z.infer<typeof CreationScopeSchema>;

/** 私人选择只接收 kind；项目选择还要求 projectId，且两种形状都拒绝额外字段。 */
export const CreationScopeSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("private") }).strict(),
  z.object({ kind: z.literal("project"), projectId: NonEmptyIdSchema }).strict(),
]);
/** 客户端输入不携带服务端分配的 scopeId 或 ownerUserId。 */
export type CreationScopeSelection = z.infer<typeof CreationScopeSelectionSchema>;

/** 供仍只传 projectId 的旧调用方使用的兼容输入。 */
export const LegacyProjectCreationScopeSchema = z
  .object({ projectId: NonEmptyIdSchema })
  .strict()
  .transform(({ projectId }): CreationScopeSelection => ({ kind: "project", projectId }));

/** 用于检查归属一致性的资源定位字段；thread/request/task/candidate 可选。 */
export const CreationScopeResourceRefSchema = z
  .object({
    scopeId: NonEmptyIdSchema,
    threadId: NonEmptyIdSchema.optional(),
    requestId: NonEmptyIdSchema.optional(),
    taskId: NonEmptyIdSchema.optional(),
    candidateId: NonEmptyIdSchema.optional(),
  })
  .strict();
/** 提供 scopeId 及需联动核对的可选子资源 id。 */
export type CreationScopeResourceRef = z.infer<typeof CreationScopeResourceRefSchema>;

/** 创作范围查询、授权与锁定失败时使用的稳定错误码。 */
export const CreationScopeErrorCodeSchema = z.enum([
  "creation_scope_not_found",
  "creation_scope_forbidden",
  "creation_scope_mismatch",
  "creation_scope_locked",
  "creation_scope_project_unavailable",
]);
/** 与本地化文案分离的稳定错误标识，供服务端映射响应语义。 */
export type CreationScopeErrorCode = z.infer<typeof CreationScopeErrorCodeSchema>;

/** 查询缓存键的固定元组形状，避免私人与项目范围发生碰撞。 */
export type CreationScopeCacheKey = readonly [
  "creation-scope",
  CreationScopeKind,
  string,
  string,
  string,
];

/** 先校验范围，再把私人和项目归属编码进独立键段；非法范围直接抛出解析错误。 */
export function creationScopeCacheKey(scope: CreationScope): CreationScopeCacheKey {
  const parsed = CreationScopeSchema.parse(scope);
  return [
    "creation-scope",
    parsed.kind,
    parsed.ownerUserId,
    parsed.kind === "project" ? `project:${parsed.projectId}` : `private:${parsed.ownerUserId}`,
    parsed.id,
  ];
}

/** 判断归属范围是否为私人范围。 */
export function isPrivateCreationScope(scope: CreationScope): scope is PrivateCreationScope {
  return scope.kind === "private";
}

/** 判断归属范围是否为项目范围。 */
export function isProjectCreationScope(scope: CreationScope): scope is ProjectCreationScope {
  return scope.kind === "project";
}
