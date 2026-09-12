import { z } from "zod";

const NonEmptyIdSchema = z.string().trim().min(1);

export const CreationScopeKindSchema = z.enum(["private", "project"]);
export type CreationScopeKind = z.infer<typeof CreationScopeKindSchema>;

const CreationScopeBaseSchema = z.object({
  id: NonEmptyIdSchema,
  ownerUserId: NonEmptyIdSchema,
  createdAt: z.number().int().nonnegative(),
});

export const PrivateCreationScopeSchema = CreationScopeBaseSchema.extend({
  kind: z.literal("private"),
  projectId: z.null(),
}).strict();
export type PrivateCreationScope = z.infer<typeof PrivateCreationScopeSchema>;

export const ProjectCreationScopeSchema = CreationScopeBaseSchema.extend({
  kind: z.literal("project"),
  projectId: NonEmptyIdSchema,
}).strict();
export type ProjectCreationScope = z.infer<typeof ProjectCreationScopeSchema>;

/** Persisted creation ownership. The id identifies a resource but never proves access. */
export const CreationScopeSchema = z.discriminatedUnion("kind", [
  PrivateCreationScopeSchema,
  ProjectCreationScopeSchema,
]);
export type CreationScope = z.infer<typeof CreationScopeSchema>;

/** Safe client input. userId and scopeId are deliberately not accepted. */
export const CreationScopeSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("private") }).strict(),
  z.object({ kind: z.literal("project"), projectId: NonEmptyIdSchema }).strict(),
]);
export type CreationScopeSelection = z.infer<typeof CreationScopeSelectionSchema>;

/** Compatibility input for existing project-only callers. */
export const LegacyProjectCreationScopeSchema = z
  .object({ projectId: NonEmptyIdSchema })
  .strict()
  .transform(({ projectId }): CreationScopeSelection => ({ kind: "project", projectId }));

export const CreationScopeResourceRefSchema = z
  .object({
    scopeId: NonEmptyIdSchema,
    threadId: NonEmptyIdSchema.optional(),
    requestId: NonEmptyIdSchema.optional(),
    taskId: NonEmptyIdSchema.optional(),
    candidateId: NonEmptyIdSchema.optional(),
  })
  .strict();
export type CreationScopeResourceRef = z.infer<typeof CreationScopeResourceRefSchema>;

export const CreationScopeErrorCodeSchema = z.enum([
  "creation_scope_not_found",
  "creation_scope_forbidden",
  "creation_scope_mismatch",
  "creation_scope_locked",
  "creation_scope_project_unavailable",
]);
export type CreationScopeErrorCode = z.infer<typeof CreationScopeErrorCodeSchema>;

export type CreationScopeCacheKey = readonly [
  "creation-scope",
  CreationScopeKind,
  string,
  string,
  string,
];

/** A collision-resistant key; no empty-string/null sentinel represents private ownership. */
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

export function isPrivateCreationScope(scope: CreationScope): scope is PrivateCreationScope {
  return scope.kind === "private";
}

export function isProjectCreationScope(scope: CreationScope): scope is ProjectCreationScope {
  return scope.kind === "project";
}
