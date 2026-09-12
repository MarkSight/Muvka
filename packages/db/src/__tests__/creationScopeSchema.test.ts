import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { agentSessions, creationScopes, creationThreads } from "../schema.js";

function config(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table);
}

describe("creation scope schema", () => {
  it("declares the private/project ownership checks and partial uniqueness", () => {
    const scope = config(creationScopes);
    expect(scope.name).toBe("creation_scopes");
    expect(scope.columns.find((column) => column.name === "owner_user_id")?.notNull).toBe(true);
    expect(scope.columns.find((column) => column.name === "project_id")?.notNull).toBe(false);
    expect(scope.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["creation_scopes_kind_check", "creation_scopes_owner_check"]),
    );
    expect(scope.indexes.map((entry) => entry.config.name)).toEqual(
      expect.arrayContaining([
        "creation_scopes_private_user_unique",
        "creation_scopes_project_unique",
        "creation_scopes_owner_idx",
      ]),
    );
    expect(
      scope.indexes
        .filter((entry) => entry.config.name.endsWith("_unique"))
        .every((entry) => entry.config.unique),
    ).toBe(true);
  });

  it("makes thread ownership mandatory and supports stable activity/deletion indexes", () => {
    const thread = config(creationThreads);
    expect(thread.name).toBe("creation_threads");
    expect(thread.columns.find((column) => column.name === "scope_id")?.notNull).toBe(true);
    expect(thread.columns.find((column) => column.name === "forked_from_thread_id")?.notNull).toBe(
      false,
    );
    expect(thread.checks.map((entry) => entry.name)).toContain(
      "creation_threads_title_source_check",
    );
    expect(thread.indexes.map((entry) => entry.config.name)).toEqual(
      expect.arrayContaining([
        "creation_threads_scope_activity_idx",
        "creation_threads_scope_deleted_idx",
      ]),
    );
    expect(thread.foreignKeys).toHaveLength(2);
  });

  it("keeps project Agent sessions project-bound", () => {
    const agent = config(agentSessions);
    expect(agent.columns.find((column) => column.name === "project_id")?.notNull).toBe(true);
    expect(agent.columns.some((column) => column.name === "scope_id")).toBe(false);
  });
});
