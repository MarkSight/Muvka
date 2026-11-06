import { join } from "node:path";
import {
  assets,
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  users,
  versionSnapshots,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { saveEpisodeWorkspace, saveScriptEpisode, saveScriptWorkspace } from "./documentCommands";

/** D-016 场景矩阵用的 projectId → `projects.projectType` 映射。 */
const SCENARIO_PROJECT_TYPES: Array<[string, string]> = [
  ["prj_comic", "comic_drama"],
  ["prj_ad", "ad_series"],
  ["prj_unknown", "interactive_novel"],
];

function makeDb() {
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
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
    .run();
  for (const [id, projectType] of SCENARIO_PROJECT_TYPES) {
    db.insert(projects)
      .values({ id, userId: "usr_1", name: id, projectType, createdAt: 1, updatedAt: 1 })
      .run();
  }
  return db;
}

function episodeRow(db: ReturnType<typeof makeDb>, id: string) {
  const row = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!row) throw new Error(`episode ${id} was not created`);
  return row;
}

function context(projectId = "prj_1", expectedVersion?: number) {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `op_${projectId}_${expectedVersion ?? "create"}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}

describe("versioned document commands", () => {
  it("snapshots and compare-and-swaps a project workspace", () => {
    const db = makeDb();
    db.insert(scriptWorkspaces)
      .values({ id: "sws_1", projectId: "prj_1", kind: "skeleton", content: "old", updatedAt: 1 })
      .run();

    const result = saveScriptWorkspace(db, context("prj_1", 0), {
      kind: "skeleton",
      content: "new",
      structured: { title: "v2" },
      note: "edit",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.version).toBe(1);
    expect(result.value.content).toBe("new");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
    expect(JSON.parse(db.select().from(versionSnapshots).get()?.snapshot ?? "{}")).toEqual({
      content: "old",
      structured: {},
    });

    const stale = saveScriptWorkspace(db, context("prj_1", 0), {
      kind: "skeleton",
      content: "stale",
    });
    expect(stale).toMatchObject({ ok: false, code: "version_conflict", retryable: true });
    expect(
      db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.id, "sws_1")).get()?.content,
    ).toBe("new");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(1);
  });

  it("creates and versions a script episode", () => {
    const db = makeDb();
    const created = saveScriptEpisode(db, context(), {
      id: "sep_1",
      episode: 1,
      name: "Episode 1",
      content: "draft",
    });
    expect(created).toMatchObject({ ok: true, version: 0 });

    const updated = saveScriptEpisode(db, context("prj_1", 0), {
      id: "sep_1",
      episode: 1,
      name: "Episode 1",
      content: "final",
      note: "agent edit",
    });
    expect(updated).toMatchObject({ ok: true, version: 1 });
    expect(db.select().from(versionSnapshots).get()?.objectKind).toBe("script_episode");
  });

  it("creates and versions an episode workspace", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_1",
        projectId: "prj_1",
        episode: 1,
        name: "Episode 1",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const created = saveEpisodeWorkspace(db, context(), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "draft",
    });
    expect(created).toMatchObject({ ok: true, version: 0 });

    const unchanged = saveEpisodeWorkspace(db, context("prj_1", 0), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "draft",
    });
    expect(unchanged).toMatchObject({ ok: true, version: 0, reused: true });
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);

    const updated = saveEpisodeWorkspace(db, context("prj_1", 0), {
      scriptEpisodeId: "sep_1",
      kind: "shooting_plan",
      content: "final",
    });
    expect(updated).toMatchObject({ ok: true, version: 1 });
    expect(db.select().from(episodeProductionWorkspaces).get()?.content).toBe("final");
  });

  it("rejects stale and cross-project writes without side effects", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_1",
        projectId: "prj_1",
        episode: 1,
        name: "Episode 1",
        content: "draft",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(
      saveScriptEpisode(db, context("prj_2", 0), {
        id: "sep_1",
        episode: 1,
        name: "Wrong project",
        content: "bad",
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_1")).get()?.content,
    ).toBe("draft");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
  });
});

describe("saveScriptEpisode continuity defaults (D-016)", () => {
  const episodeInput = { episode: 1, name: "EP1", content: "" };

  it("gives a newly created comic_drama episode the comic-drama default", () => {
    const db = makeDb();
    // `prj_1` 没写 projectType，按 schema 默认值算漫剧项目。
    for (const projectId of ["prj_comic", "prj_1"]) {
      const id = `sep_${projectId}`;
      const created = saveScriptEpisode(db, context(projectId), { id, ...episodeInput });
      expect(created).toMatchObject({ ok: true, version: 0 });
      expect(episodeRow(db, id)).toMatchObject({
        continuityPolicy: "manual",
        continuityEnforcement: "warn",
      });
    }
  });

  it("keeps the legacy pair for non-comic and unknown scenarios", () => {
    const db = makeDb();
    // `prj_ad` 是 ad_series；`prj_unknown` 的项目类型不在场景注册表里。
    for (const projectId of ["prj_ad", "prj_unknown"]) {
      const id = `sep_${projectId}`;
      expect(saveScriptEpisode(db, context(projectId), { id, ...episodeInput })).toMatchObject({
        ok: true,
        version: 0,
      });
      expect(episodeRow(db, id)).toMatchObject({
        continuityPolicy: "manual",
        continuityEnforcement: "off",
      });
    }
  });

  it("never rewrites the continuity settings of an existing legacy off episode", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_legacy",
        projectId: "prj_comic",
        episode: 1,
        name: "EP1",
        content: "draft",
        continuityPolicy: "manual",
        continuityEnforcement: "off",
        version: 4,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(
      saveScriptEpisode(db, context("prj_comic", 4), {
        id: "sep_legacy",
        episode: 1,
        name: "EP1",
        content: "final",
      }),
    ).toMatchObject({ ok: true, version: 5 });
    expect(episodeRow(db, "sep_legacy")).toMatchObject({
      content: "final",
      continuityPolicy: "manual",
      continuityEnforcement: "off",
      version: 5,
    });
  });

  it("does not churn continuity fields on a no-op re-save or a content edit", () => {
    const db = makeDb();
    expect(
      saveScriptEpisode(db, context("prj_comic"), { id: "sep_comic", ...episodeInput }),
    ).toMatchObject({ ok: true, version: 0 });
    const created = episodeRow(db, "sep_comic");

    expect(
      saveScriptEpisode(db, context("prj_comic", 0), { id: "sep_comic", ...episodeInput }),
    ).toMatchObject({ ok: true, version: 0, reused: true });
    expect(episodeRow(db, "sep_comic")).toEqual(created);

    expect(
      saveScriptEpisode(db, context("prj_comic", 0), {
        id: "sep_comic",
        ...episodeInput,
        content: "final",
      }),
    ).toMatchObject({ ok: true, version: 1 });
    expect(episodeRow(db, "sep_comic")).toMatchObject({
      content: "final",
      version: 1,
      continuityPolicy: "manual",
      continuityEnforcement: "warn",
    });
  });
});

describe("document write boundary stores id tokens (D-610)", () => {
  function seeded() {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "ast_room",
          projectId: "prj_1",
          type: "scene",
          name: "病房",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_a",
          projectId: "prj_1",
          type: "character",
          name: "林晚",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_b",
          projectId: "prj_1",
          type: "character",
          name: "林晚",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    return db;
  }

  it("saveScriptEpisode stores the id for a unique name and reports ambiguous ones", () => {
    const db = seeded();
    const created = saveScriptEpisode(db, context(), {
      episode: 1,
      name: "EP1",
      content: "@[asset:病房] 内，@[asset:林晚] 醒来",
    });
    expect(created).toMatchObject({
      ok: true,
      value: { content: "@[asset:ast_room] 内，@[asset:林晚] 醒来" },
      details: { mentionIssues: { ambiguous: ["林晚"] } },
    });
  });

  it("saveScriptWorkspace and saveEpisodeWorkspace canonicalize content", () => {
    const db = seeded();
    expect(
      saveScriptWorkspace(db, context(), { kind: "outline", content: "去 @[asset:病房]" }),
    ).toMatchObject({ ok: true, value: { content: "去 @[asset:ast_room]" } });
    const episode = saveScriptEpisode(db, context(), { episode: 2, name: "EP2", content: "x" });
    if (!episode.ok) throw new Error("episode setup failed");
    expect(
      saveEpisodeWorkspace(db, context(), {
        scriptEpisodeId: episode.value.id,
        kind: "notes",
        content: "回 @[asset:病房]",
      }),
    ).toMatchObject({ ok: true, value: { content: "回 @[asset:ast_room]" } });
  });
});
