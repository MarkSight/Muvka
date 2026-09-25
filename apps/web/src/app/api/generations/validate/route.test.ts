import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * T-E05-F02-027 route-level contract tests (D-009/D-017/D-021).
 *
 * Real SQLite (:memory:) database and the real route handler; only the
 * cookie-session guard is stubbed (next/headers has no request scope under
 * vitest). The zero-persistence proof snapshots every user table's row count
 * around repeated calls — validate must never write anything.
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, projects, users } = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { createCreationThread } = await import("@/lib/server/dataObjects/creationThreadCommands");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: 2, updatedAt: 2 },
  ])
  .run();

const VALIDATE_URL = "http://localhost/api/generations/validate";

interface VideoRecipeOverrides {
  audioIntent?: "silent" | "native";
  resolution?: string;
}

// Text-only H3 drafts run on the dedicated Config A text-to-video workflow.
const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_cb93f437dc5fd310";

/**
 * 768P is the local ComfyUI MiniMax H3 Config A deployment's resolution, and
 * its output audio is ALWAYS on (native H3 audio+video). Flipping audioIntent
 * to "silent" therefore leaves no legal profile anywhere in the (local-only)
 * registry while still producing the audio_output_unsupported conflict.
 */
function videoRecipe(overrides: VideoRecipeOverrides = {}) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "黄昏时分的城市天际线延时摄影" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: overrides.resolution ?? "768P",
        frameRatePolicy: "provider_native",
        audioIntent: overrides.audioIntent ?? "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  };
}

function post(body: unknown) {
  return POST(
    new Request(VALIDATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function tableRowCounts(): string {
  const tables = (
    db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
  )
    .map((row) => row.name)
    .sort();
  return JSON.stringify(
    tables.map((table) => [
      table,
      (db.$client.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c,
    ]),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
});

describe("POST /api/generations/validate", () => {
  it("validates a legal H3 recipe and projects the local ComfyUI Config A capability", async () => {
    const response = await post({ scope: { kind: "private" }, recipe: videoRecipe() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      valid: boolean;
      normalizedRecipe: { output: { video: { audioIntent: string } } };
      capabilities: { modelName: string }[];
      automaticAdjustments: unknown[];
    };
    expect(body.valid).toBe(true);
    expect(body.normalizedRecipe.output.video.audioIntent).toBe("native");
    expect(body.capabilities.map((capability) => capability.modelName)).toContain(
      COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    );
    // D-009: no silent degradation — validate never invents adjustments.
    expect(body.automaticAdjustments).toEqual([]);
  });

  it("aggregates field-level conflicts for a recipe no profile can run", async () => {
    const response = await post({
      scope: { kind: "private" },
      recipe: videoRecipe({ audioIntent: "silent" }),
    });
    // A failed precheck is a valid answer — 200, never 422.
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      valid: boolean;
      conflicts: { code: string; path: (string | number)[] }[];
      profileConflicts: { profileRef: string; conflicts: { code: string }[] }[];
      allCapabilities: { modelName: string; modality: string }[];
    };
    expect(body.valid).toBe(false);
    expect(body.conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
    // Every registry profile is rejected (1 image + 2 video), and the flat
    // list is deduped.
    expect(body.profileConflicts).toHaveLength(4);
    const h3 = body.profileConflicts.find((entry) =>
      entry.profileRef.startsWith(`comfyui:${COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME}:`),
    );
    expect(h3?.conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
    const flatKeys = body.conflicts.map(
      (conflict) => `${conflict.code}:${conflict.path.join("/")}`,
    );
    expect(new Set(flatKeys).size).toBe(flatKeys.length);
    // D-009: the real capability matrix ships even on the invalid branch so
    // the spec bar can bootstrap out of an illegal default draft.
    expect(body.allCapabilities.map((capability) => capability.modelName)).toContain(
      COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    );
    expect(body.allCapabilities.some((capability) => capability.modality === "video")).toBe(true);
    expect(body.allCapabilities.some((capability) => capability.modality === "image")).toBe(true);
  });

  it("leaves zero persisted rows when the same request is replayed", async () => {
    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
    });
    expect(thread.ok).toBe(true);
    const threadId = thread.ok ? thread.value.id : "";

    const requestBodies = [
      { scope: { kind: "private" }, threadId, recipe: videoRecipe() },
      { scope: { kind: "private" }, recipe: videoRecipe({ audioIntent: "silent" }) },
      { scope: { kind: "project", projectId: "prj_1" }, recipe: videoRecipe() },
    ];

    const before = tableRowCounts();
    for (let round = 0; round < 2; round++) {
      for (const body of requestBodies) {
        const response = await post(body);
        expect(response.status).toBe(200);
      }
    }
    expect(tableRowCounts()).toBe(before);
  });

  it("answers structurally incomplete drafts with the capability matrix, envelopes with 400", async () => {
    // D-009: an unknown mode or an empty prompt is a normal in-progress draft —
    // validate answers 200 with recipe_incomplete plus the full matrix so the
    // spec bar can bootstrap; only non-object envelopes are malformed.
    for (const draft of [
      { ...videoRecipe(), mode: "teleport" },
      { ...videoRecipe(), prompt: { text: "" } },
    ]) {
      const response = await post({ scope: { kind: "private" }, recipe: draft });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        valid: boolean;
        conflicts: { code: string }[];
        allCapabilities: { modelName: string }[];
      };
      expect(body.valid).toBe(false);
      expect(body.conflicts[0]?.code).toBe("recipe_incomplete");
      expect(body.allCapabilities.map((capability) => capability.modelName)).toContain(
        COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
      );
    }

    const notAnObject = await post({ scope: { kind: "private" }, recipe: "video please" });
    expect(notAnObject.status).toBe(400);
    expect(await notAnObject.json()).toEqual({ error: "invalid_recipe" });
  });

  it("rejects malformed envelopes with invalid_input, including forged ownership", async () => {
    const missingScope = await post({ recipe: videoRecipe() });
    expect(missingScope.status).toBe(400);
    expectInvalidInputDto(await missingScope.json(), ["scope"]);

    const forged = await post({
      scope: { kind: "private" },
      scopeId: "scs_forge",
      recipe: videoRecipe(),
    });
    expect(forged.status).toBe(400);
    expectInvalidInputDto(await forged.json(), ["Unrecognized key"]);
  });

  it("reads foreign or missing projects and invisible threads as not found", async () => {
    const foreignProject = await post({
      scope: { kind: "project", projectId: "prj_2" },
      recipe: videoRecipe(),
    });
    expect(foreignProject.status).toBe(404);
    const missingProject = await post({
      scope: { kind: "project", projectId: "prj_missing" },
      recipe: videoRecipe(),
    });
    expect(missingProject.status).toBe(404);

    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
    });
    const threadId = thread.ok ? thread.value.id : "";
    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreignThread = await post({
      scope: { kind: "private" },
      threadId,
      recipe: videoRecipe(),
    });
    expect(foreignThread.status).toBe(404);
    expect(await foreignThread.json()).toEqual({ error: "not_found" });
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await post({ scope: { kind: "private" }, recipe: videoRecipe() });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });
});
