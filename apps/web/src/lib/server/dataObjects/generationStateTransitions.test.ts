import { join } from "node:path";
import { assets, createDb, projects, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { transitionAssetGeneration } from "./generationStateTransitions";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}
const context = {
  projectId: "prj_1",
  actor: "worker" as const,
  source: "task" as const,
  operationId: "op_state",
};

describe("asset generation transitions", () => {
  it("follows queue, start and success edges", () => {
    const db = fixture();
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue"),
    ).toMatchObject({ ok: true, value: { generationState: "queued" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start"),
    ).toMatchObject({ ok: true, value: { generationState: "generating" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "succeed", {
        generatedImagePath: "local://result.png",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        generationState: "succeeded",
        generatedImagePath: "local://result.png",
        structured: { provenance: "synthesized" },
      },
    });
  });

  it("rejects terminal rollback and late completion after cancellation", () => {
    const db = fixture();
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue");
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start");
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "cancel"),
    ).toMatchObject({ ok: true, value: { generationState: "idle" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "succeed", {
        generatedImagePath: "late.png",
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("supports failure retry without permitting duplicate start", () => {
    const db = fixture();
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "queue");
    transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start");
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "start"),
    ).toMatchObject({ ok: true, reused: true });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "fail", {
        errorReason: "boom",
      }),
    ).toMatchObject({ ok: true, value: { generationState: "failed", errorReason: "boom" } });
    expect(
      transitionAssetGeneration(db, context, { kind: "asset", id: "ast_1" }, "retry"),
    ).toMatchObject({ ok: true, value: { generationState: "queued" } });
  });
});
