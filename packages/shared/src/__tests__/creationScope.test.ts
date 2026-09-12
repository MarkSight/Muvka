import { describe, expect, it } from "vitest";
import {
  CreationScopeResourceRefSchema,
  CreationScopeSchema,
  CreationScopeSelectionSchema,
  LegacyProjectCreationScopeSchema,
  creationScopeCacheKey,
  isPrivateCreationScope,
  isProjectCreationScope,
} from "../creationScope.js";

const privateScope = {
  id: "csc_private_1",
  kind: "private" as const,
  ownerUserId: "user_1",
  projectId: null,
  createdAt: 1,
};

const projectScope = {
  id: "csc_project_1",
  kind: "project" as const,
  ownerUserId: "user_1",
  projectId: "project_1",
  createdAt: 2,
};

describe("CreationScopeSchema", () => {
  it("accepts the two valid ownership shapes", () => {
    expect(CreationScopeSchema.parse(privateScope)).toEqual(privateScope);
    expect(CreationScopeSchema.parse(projectScope)).toEqual(projectScope);
    expect(isPrivateCreationScope(privateScope)).toBe(true);
    expect(isProjectCreationScope(projectScope)).toBe(true);
  });

  it.each([
    { ...privateScope, projectId: "project_1" },
    { ...projectScope, projectId: null },
    { ...projectScope, projectId: "" },
    { ...privateScope, ownerUserId: "" },
    { ...privateScope, id: "" },
    { ...privateScope, kind: "workspace" },
    { ...privateScope, userId: "forged" },
  ])("rejects invalid or ambiguous persisted ownership: %#", (value) => {
    expect(CreationScopeSchema.safeParse(value).success).toBe(false);
  });
});

describe("CreationScopeSelectionSchema", () => {
  it("accepts only authorization-safe client choices", () => {
    expect(CreationScopeSelectionSchema.parse({ kind: "private" })).toEqual({ kind: "private" });
    expect(CreationScopeSelectionSchema.parse({ kind: "project", projectId: "project_1" })).toEqual(
      { kind: "project", projectId: "project_1" },
    );
  });

  it.each([
    { kind: "private", projectId: "project_1" },
    { kind: "private", scopeId: "forged" },
    { kind: "project" },
    { kind: "project", projectId: "" },
    { kind: "project", projectId: "project_1", userId: "forged" },
  ])("rejects extra authority and missing project identity: %#", (value) => {
    expect(CreationScopeSelectionSchema.safeParse(value).success).toBe(false);
  });

  it("adapts the legacy project-only DTO without accepting an empty sentinel", () => {
    expect(LegacyProjectCreationScopeSchema.parse({ projectId: "project_1" })).toEqual({
      kind: "project",
      projectId: "project_1",
    });
    expect(LegacyProjectCreationScopeSchema.safeParse({ projectId: "" }).success).toBe(false);
  });
});

describe("creation scope references and cache keys", () => {
  it("keeps resource lineage structured", () => {
    expect(
      CreationScopeResourceRefSchema.parse({
        scopeId: "csc_private_1",
        threadId: "cth_1",
        requestId: "grq_1",
        taskId: "tsk_1",
        candidateId: "mca_1",
      }),
    ).toEqual({
      scopeId: "csc_private_1",
      threadId: "cth_1",
      requestId: "grq_1",
      taskId: "tsk_1",
      candidateId: "mca_1",
    });
  });

  it("uses explicit private/project namespaces with no empty sentinel", () => {
    const privateKey = creationScopeCacheKey(privateScope);
    const projectKey = creationScopeCacheKey(projectScope);

    expect(privateKey).toEqual([
      "creation-scope",
      "private",
      "user_1",
      "private:user_1",
      "csc_private_1",
    ]);
    expect(projectKey).toEqual([
      "creation-scope",
      "project",
      "user_1",
      "project:project_1",
      "csc_project_1",
    ]);
    expect(privateKey).not.toContain("");
    expect(projectKey).not.toContain("");
    expect(privateKey).not.toEqual(projectKey);
  });
});
