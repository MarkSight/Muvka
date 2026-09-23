import { join } from "node:path";
import { assets, createDb, projects, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({
      id: "usr_consumer",
      name: "Consumer",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_consumer",
      userId: "usr_consumer",
      name: "Consumer",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_legacy",
      projectId: "prj_consumer",
      type: "character",
      name: "Legacy character",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("shared continuity generation consumers", () => {
  it("keeps page, Agent and batch decisions identical and requires attributable confirmation", () => {
    const db = fixture();
    const target = { kind: "asset" as const, assetId: "ast_legacy" };
    const common = { projectId: "prj_consumer", target };
    const decisions = [
      admitGenerationConsumer(db, common), // page route adapter
      admitGenerationConsumer(db, common), // Agent create_task adapter
      admitGenerationConsumer(db, common), // promo batch adapter
    ];
    for (const decision of decisions) {
      expect(decision).toMatchObject({
        ok: true,
        value: {
          decision: "requires_confirmation",
          errorCode: "continuity_confirmation_required",
          code: "unverifiable_legacy",
        },
      });
    }
    expect(decisions[1]).toEqual(decisions[0]);
    expect(decisions[2]).toEqual(decisions[0]);

    const bareBoolean = admitGenerationConsumer(db, { ...common, confirmed: true });
    expect(bareBoolean).toMatchObject({ ok: true, value: { decision: "requires_confirmation" } });
    const attributable = admitGenerationConsumer(db, {
      ...common,
      confirmed: true,
      actor: "usr_consumer",
      reason: "Accepted the unverifiable legacy visual from the generation form.",
    });
    expect(attributable).toMatchObject({ ok: true, value: { decision: "ready" } });
    expect(db.$client.prepare("SELECT COUNT(*) AS count FROM tasks").get()).toEqual({ count: 0 });
  });
});
