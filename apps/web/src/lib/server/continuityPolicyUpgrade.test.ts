import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getEpisodeContinuity, updateEpisodeContinuity } from "./dataObjects/continuityCommands";
import type { OperationContext } from "./dataObjects/contracts";
import {
  UPGRADE_PREVIEW_ITEM_LIMIT,
  type UpgradeEpisodeContinuityPolicyInput,
  upgradeEpisodeContinuityPolicy,
} from "./dataObjects/scriptEpisodeCommands";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const [id, projectType] of [
    ["prj_comic", "comic_drama"],
    ["prj_ad", "ad_series"],
    ["prj_other", "comic_drama"],
  ] as const) {
    db.insert(projects)
      .values({ id, userId: "usr_1", name: id, projectType, createdAt: 1, updatedAt: 1 })
      .run();
  }
  for (const [id, projectId] of [
    ["sep_comic", "prj_comic"],
    ["sep_ad", "prj_ad"],
    ["sep_other", "prj_other"],
  ] as const) {
    db.insert(scriptEpisodes)
      .values({
        id,
        projectId,
        episode: 1,
        name: "EP1",
        continuityPolicy: "manual",
        continuityEnforcement: "off",
        version: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  db.insert(storyboards)
    .values([
      // Missing image → deterministic block the upgrade would start enforcing.
      {
        id: "stb_no_image",
        projectId: "prj_comic",
        scriptEpisodeId: "sep_comic",
        order: 1,
        visualPrompt: "Lin drops the seal on the counter",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  return db;
}

function context(
  projectId: string,
  expectedVersion?: number,
  overrides: Partial<OperationContext> = {},
): OperationContext {
  return {
    projectId,
    actor: "user",
    source: "api",
    operationId: "op_upgrade",
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    ...overrides,
  };
}

function episodeRow(db: MarkArtLandDb, id: string) {
  const row = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!row) throw new Error(`episode ${id} missing`);
  return row;
}

describe("continuity policy upgrade preview", () => {
  it("returns the audit preview without writing anything", () => {
    const db = makeDb();
    const result = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
    });
    if (!result.ok) throw new Error("expected preview to succeed");
    expect(result.value).toMatchObject({
      scriptEpisodeId: "sep_comic",
      projectId: "prj_comic",
      scenario: "comic_drama",
      comicDrama: true,
      current: { policy: "manual", enforcement: "off", version: 0 },
      target: { policy: "manual", enforcement: "warn" },
      changed: true,
      applied: false,
      requiresConfirmation: true,
      version: 0,
    });
    expect(result.value.audit.status).toBe("blocked");
    expect(result.value.audit.counts.blocked).toBeGreaterThan(0);
    expect(result.value.audit.items.map((item) => item.code)).toContain("continuity_missing_image");
    expect(result.value.audit.items.some((item) => item.code.includes("unverifiable"))).toBe(true);
    expect(result.changes).toEqual([]);
    expect(result.reused).toBe(true);
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      continuityPolicy: "manual",
      continuityEnforcement: "off",
      version: 0,
    });
  });

  it("bounds the preview item list while keeping complete counts", () => {
    const db = makeDb();
    db.insert(storyboards)
      .values(
        Array.from({ length: UPGRADE_PREVIEW_ITEM_LIMIT + 5 }, (_unused, index) => ({
          id: `stb_extra_${index}`,
          projectId: "prj_comic",
          scriptEpisodeId: "sep_comic",
          order: index + 2,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    const result = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
    });
    if (!result.ok) throw new Error("expected preview to succeed");
    expect(result.value.audit.items).toHaveLength(UPGRADE_PREVIEW_ITEM_LIMIT);
    expect(result.value.audit.omitted).toBeGreaterThan(0);
    // The seeded missing-image storyboard plus the extra ones.
    expect(result.value.audit.counts.blocked).toBe(UPGRADE_PREVIEW_ITEM_LIMIT + 6);
  });

  it("keeps a non comic scenario unchanged even when confirmed", () => {
    const db = makeDb();
    const result = upgradeEpisodeContinuityPolicy(db, context("prj_ad", 0), {
      scriptEpisodeId: "sep_ad",
      confirmed: true,
    });
    if (!result.ok) throw new Error("expected no-op to succeed");
    expect(result.value).toMatchObject({
      scenario: "ad_series",
      comicDrama: false,
      target: { policy: "manual", enforcement: "off" },
      changed: false,
      applied: false,
      requiresConfirmation: false,
      version: 0,
    });
    expect(episodeRow(db, "sep_ad")).toMatchObject({ continuityEnforcement: "off", version: 0 });
  });
});

describe("continuity policy upgrade confirmation", () => {
  it("applies the upgrade only with an explicit strict boolean", () => {
    const db = makeDb();
    const withoutFlag = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
    });
    expect(withoutFlag.ok && withoutFlag.value.applied).toBe(false);
    const withFalse = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: false,
    });
    if (!withFalse.ok) throw new Error("expected explicit false to be a valid preview");
    expect(withFalse.value).toMatchObject({ applied: false, requiresConfirmation: true });
    expect(episodeRow(db, "sep_comic")).toMatchObject({ continuityEnforcement: "off", version: 0 });

    const applied = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    if (!applied.ok) throw new Error("expected confirm to apply");
    expect(applied.value).toMatchObject({
      applied: true,
      changed: true,
      requiresConfirmation: false,
      version: 1,
      current: { policy: "manual", enforcement: "off", version: 0 },
      target: { policy: "manual", enforcement: "warn" },
    });
    expect(applied.value.audit.counts.blocked).toBeGreaterThan(0);
    expect(applied.changes.map((change) => change.domain)).toContain("script_episodes");
    expect(applied.reused).toBe(false);
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      continuityPolicy: "manual",
      continuityEnforcement: "warn",
      version: 1,
    });
  });

  it("rejects a non boolean confirmation instead of coercing it", () => {
    const db = makeDb();
    const result = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: "true",
    } as unknown as UpgradeEpisodeContinuityPolicyInput);
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
    expect(episodeRow(db, "sep_comic")).toMatchObject({ continuityEnforcement: "off", version: 0 });
  });

  it("never confirms implicitly on a batch/task entry point", () => {
    const db = makeDb();
    const result = upgradeEpisodeContinuityPolicy(
      db,
      context("prj_comic", 0, { actor: "system", source: "task" }),
      { scriptEpisodeId: "sep_comic" },
    );
    if (!result.ok) throw new Error("expected batch preview to succeed");
    expect(result.value).toMatchObject({ applied: false, requiresConfirmation: true, version: 0 });
    expect(result.changes).toEqual([]);
    expect(episodeRow(db, "sep_comic")).toMatchObject({ continuityEnforcement: "off", version: 0 });
  });

  it("is idempotent: re-running after the upgrade mints no new version", () => {
    const db = makeDb();
    const first = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    if (!first.ok) throw new Error("expected first confirm to apply");
    const second = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 1), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    if (!second.ok) throw new Error("expected second confirm to be a no-op");
    expect(second.value).toMatchObject({
      applied: false,
      changed: false,
      requiresConfirmation: false,
      version: 1,
      target: { policy: "manual", enforcement: "warn" },
    });
    expect(second.changes).toEqual([]);
    expect(second.reused).toBe(true);
    const third = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 1), {
      scriptEpisodeId: "sep_comic",
    });
    expect(third.ok && third.value.version).toBe(1);
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      continuityEnforcement: "warn",
      version: 1,
    });
  });

  it("never weakens an enforcement and never rewrites the policy", () => {
    const db = makeDb();
    db.update(scriptEpisodes)
      .set({ continuityPolicy: "inherit_previous_output", continuityEnforcement: "off" })
      .where(eq(scriptEpisodes.id, "sep_comic"))
      .run();
    const upgraded = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    if (!upgraded.ok) throw new Error("expected confirm to apply");
    expect(upgraded.value.target).toEqual({
      policy: "inherit_previous_output",
      enforcement: "warn",
    });

    db.update(scriptEpisodes)
      .set({ continuityEnforcement: "block_deterministic" })
      .where(eq(scriptEpisodes.id, "sep_ad"))
      .run();
    const stronger = upgradeEpisodeContinuityPolicy(db, context("prj_ad", 0), {
      scriptEpisodeId: "sep_ad",
      confirmed: true,
    });
    if (!stronger.ok) throw new Error("expected stronger enforcement to be a no-op");
    expect(stronger.value).toMatchObject({
      changed: false,
      applied: false,
      target: { enforcement: "block_deterministic" },
      version: 0,
    });
  });
});

describe("continuity policy upgrade locking and scope", () => {
  it("rejects a stale preview with a stable version conflict", () => {
    const db = makeDb();
    const applied = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    expect(applied.ok).toBe(true);
    const stale = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    expect(stale).toMatchObject({
      ok: false,
      code: "version_conflict",
      retryable: true,
      details: { currentVersion: 1 },
    });
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      continuityEnforcement: "warn",
      version: 1,
    });
  });

  it("requires an integer expectedVersion for preview and confirm alike", () => {
    const db = makeDb();
    expect(
      upgradeEpisodeContinuityPolicy(db, context("prj_comic"), { scriptEpisodeId: "sep_comic" }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      upgradeEpisodeContinuityPolicy(db, context("prj_comic", 1.5), {
        scriptEpisodeId: "sep_comic",
        confirmed: true,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(episodeRow(db, "sep_comic")).toMatchObject({ continuityEnforcement: "off", version: 0 });
  });

  it("does not let concurrent confirms last-write-win", () => {
    const db = makeDb();
    const first = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    const second = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, code: "version_conflict" });
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      continuityEnforcement: "warn",
      version: 1,
    });
  });

  it("fails a preview invalidated by an intervening policy write", () => {
    const db = makeDb();
    const preview = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
    });
    if (!preview.ok) throw new Error("expected preview to succeed");
    const written = updateEpisodeContinuity(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      enforcement: "block_deterministic",
    });
    expect(written.ok).toBe(true);
    const confirm = upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
      scriptEpisodeId: "sep_comic",
      confirmed: true,
    });
    expect(confirm).toMatchObject({ ok: false, code: "version_conflict" });
    const state = getEpisodeContinuity(db, context("prj_comic"), "sep_comic");
    expect(state.ok && state.value).toMatchObject({
      enforcement: "block_deterministic",
      version: 1,
    });
  });

  it("rejects cross-project ids without touching the foreign row", () => {
    const db = makeDb();
    expect(
      upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
        scriptEpisodeId: "sep_other",
        confirmed: true,
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(
      upgradeEpisodeContinuityPolicy(db, context("prj_comic", 0), {
        scriptEpisodeId: "missing",
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(episodeRow(db, "sep_other")).toMatchObject({ continuityEnforcement: "off", version: 0 });
  });
});
