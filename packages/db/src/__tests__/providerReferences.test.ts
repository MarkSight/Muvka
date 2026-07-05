import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "../client.js";
import { runMigrations } from "../migrate.js";
import { providerFileReferences, providerSkillReferences } from "../schema.js";

describe("provider reference migrations", () => {
  it("creates file and skill reference cache tables with JSON references", () => {
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    db.insert(providerFileReferences)
      .values({
        id: "pfr_1",
        localRef: "data://projects/p/uploads/a.pdf",
        sha256: "hash",
        byteLength: 12,
        mediaType: "application/pdf",
        filename: "a.pdf",
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        providerReference: { anthropic: "file_1" },
        state: "ready",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerSkillReferences)
      .values({
        id: "psr_1",
        skillName: "style-pack",
        skillMd5: "md5",
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        providerReference: { anthropic: "skill_1" },
        state: "ready",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(db.select().from(providerFileReferences).get()?.providerReference).toEqual({
      anthropic: "file_1",
    });
    expect(db.select().from(providerSkillReferences).get()?.providerReference).toEqual({
      anthropic: "skill_1",
    });
  });
});
