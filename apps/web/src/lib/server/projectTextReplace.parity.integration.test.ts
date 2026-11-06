/**
 * 术语替换的 API 与 Agent 一致性：同一份选择经路由与经 `write_project_state` 工具产出同一批次条目；
 * Agent 路径必须带审批凭证，且只开放 `replace` 动作；`read_project_state` 的匹配上下文被截短。
 */
import { join } from "node:path";
import {
  type ToolApprovalContext,
  type ToolContext,
  buildAgentToolRegistry,
  createToolApprovalCredential,
} from "@muvka/agent";
import {
  type MuvkaDb,
  assets,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  users,
  versionSnapshots,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ value: undefined as unknown, userId: "usr_1" }));
vi.mock("./context", () => ({ serverContext: () => fixture.value }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => fixture.value }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));

import { POST as APPLY } from "@/app/api/projects/[projectId]/text-replacements/route";
import { stateAccess } from "./agent";
import { searchProjectText } from "./projectTextSearch";

const secret = "parity-secret";
let requested: Parameters<NonNullable<ToolApprovalContext["request"]>>[0] | undefined;

function seed(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_a", "prj_b"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(novels)
      .values({
        id: `nvl_${id}`,
        projectId: id,
        title: "Book",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      .run();
    db.insert(chapters)
      .values({
        id: `chp_${id}`,
        novelId: `nvl_${id}`,
        projectId: id,
        index: 0,
        title: "Mia at night",
        content: `${"x".repeat(60)}Mia${"y".repeat(60)}`,
        createdAt: 1,
      } as never)
      .run();
    db.insert(assets)
      .values({
        id: `ast_${id}`,
        projectId: id,
        type: "character",
        name: "Mia",
        prompt: "Mia portrait",
        createdAt: 1,
        updatedAt: 1,
      } as never)
      .run();
  }
  return db;
}

function toolContext(projectId: string): ToolContext {
  return {
    projectId,
    sessionId: "parity-session",
    state: stateAccess(projectId),
    enqueueInjection: () => {},
    runSubagent: async () => "",
    approval: {
      hmacSecret: secret,
      request: async (input) => {
        requested = input;
        return {
          ...input,
          requestId: "parity-request",
          status: "requested",
          expiresAt: Date.now() + 60_000,
        };
      },
    },
  };
}

const options = {
  turnId: "parity-turn",
  toolCallId: "parity-call",
  policy: { allowed: ["write_project_state", "read_project_state"] },
};

function approved() {
  if (!requested) throw new Error("no approval request");
  const { toolArgs: _toolArgs, ...binding } = requested;
  return createToolApprovalCredential(
    {
      ...binding,
      requestId: "parity-request",
      status: "approved",
      expiresAt: Date.now() + 60_000,
    },
    secret,
  );
}

function selectionsOf(db: MuvkaDb, projectId: string) {
  return searchProjectText(db, projectId, {
    find: "Mia",
    options: { caseSensitive: true, wholeWord: false },
  }).items.map((item) => ({
    objectKind: item.objectKind,
    objectId: item.objectId,
    sourceHash: item.sourceHash,
    fields: item.fields.map((field) => ({ ref: field.ref, matchIndexes: "all" as const })),
  }));
}

/** 批次里与来源无关的部分：条目（对象类型、字段、原值、哈希）与下游影响。 */
function normalizedBatch(db: MuvkaDb, projectId: string) {
  const record = db
    .select()
    .from(versionSnapshots)
    .where(eq(versionSnapshots.projectId, projectId))
    .all()
    .find((row) => row.objectKind === "text_replacement");
  if (!record) throw new Error("no batch");
  const batch = JSON.parse(record.snapshot);
  return {
    find: batch.find,
    replace: batch.replace,
    options: batch.options,
    entries: batch.entries.map((entry: { ref: { objectId: string } }) => ({
      ...entry,
      ref: { ...entry.ref, objectId: entry.ref.objectId.replace(/prj_[ab]/, "PRJ") },
    })),
  };
}

let db: MuvkaDb;

beforeEach(() => {
  db = seed();
  fixture.value = { db, taskCenter: new TaskCenter(db, { pollMs: 100_000 }) };
  requested = undefined;
});

describe("text replacement parity (D-617)", () => {
  it("API and Agent tool produce identical batches; the Agent path requires an approval credential", async () => {
    // API 路径：prj_a
    const apiResponse = await APPLY(
      new Request("http://x", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          find: "Mia",
          replace: "Lina",
          selections: selectionsOf(db, "prj_a"),
          confirmDestructive: true,
        }),
      }),
      { params: Promise.resolve({ projectId: "prj_a" }) },
    );
    expect(apiResponse.status).toBe(200);

    // Agent 路径：prj_b；没有凭证 → 需要审批，不产生副作用
    const tools = buildAgentToolRegistry();
    const args = {
      kind: "text_replacement",
      action: "replace",
      data: { find: "Mia", replace: "Lina", selections: selectionsOf(db, "prj_b") },
    };
    const ctx = toolContext("prj_b");
    expect(await tools.execute("write_project_state", args, ctx, options)).toMatchObject({
      error: { code: "approval_required" },
    });
    expect(db.select().from(assets).where(eq(assets.id, "ast_prj_b")).get()?.name).toBe("Mia");

    const result = await tools.execute("write_project_state", args, ctx, {
      ...options,
      approvalCredential: approved(),
    });
    expect(result).toMatchObject({ ok: true, objects: 2 });
    expect(db.select().from(assets).where(eq(assets.id, "ast_prj_b")).get()?.name).toBe("Lina");

    expect(normalizedBatch(db, "prj_b")).toEqual(normalizedBatch(db, "prj_a"));
    const sources = db
      .select()
      .from(versionSnapshots)
      .all()
      .filter((row) => row.objectKind === "text_replacement")
      .map((row) => JSON.parse(row.snapshot) as { actor: string; source: string });
    expect(sources.map((item) => `${item.actor}/${item.source}`).sort()).toEqual([
      "agent/agent_tool",
      "user/api",
    ]);
  });

  it("only opens the replace action to the Agent and leaves undo to the UI", async () => {
    const state = stateAccess("prj_b");
    for (const action of ["upsert", "undo", "delete"]) {
      expect(
        await state.write("text_replacement", { batchId: "trb_1" }, action, undefined),
      ).toEqual({ error: "unsupported_action" });
    }
    expect(await state.write("text_replacement", { find: "" }, "replace", undefined)).toEqual({
      error: "invalid_input",
    });
  });

  it("reads text matches with a shortened context and rejects invalid queries", async () => {
    const state = stateAccess("prj_b");
    const result = (await state.read("text_matches", { find: "Mia" })) as {
      items: Array<{
        objectId: string;
        sourceHash: string;
        fields: Array<{
          ref: { fieldId: string };
          matches: Array<{ before: string; after: string }>;
        }>;
      }>;
    };
    const chapter = result.items.find((item) => item.objectId === "chp_prj_b");
    expect(chapter?.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    const content = chapter?.fields.find((field) => field.ref.fieldId === "content");
    expect(content?.matches[0]?.before).toHaveLength(20);
    expect(content?.matches[0]?.after).toHaveLength(20);
    expect(result.items.some((item) => item.objectId === "chp_prj_a")).toBe(false);
    expect(await state.read("text_matches", { find: "" })).toEqual({ error: "invalid_input" });
    expect(await state.read("text_matches", { find: "Mia", groups: ["nope"] })).toEqual({
      error: "invalid_input",
    });
  });
});
