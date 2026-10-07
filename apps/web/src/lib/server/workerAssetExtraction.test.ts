import type { LlmCallInput, LlmClient, LlmResponse } from "@markartland/agent";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  eq,
  novels,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyBible,
  tasks,
  users,
} from "@markartland/db";
import { readAssetVisualSpec } from "@markartland/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGenerationStreamRegistry } from "./generationStream";
import { runAssetExtraction } from "./workers";

function response(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1 },
    finishReason: "stop",
  };
}

function visualSpec(
  kind: "character" | "scene" | "prop",
  canonicalName: string,
  aliases: string[] = [],
) {
  return { version: 1, kind, canonicalName, aliases, sourceRefs: [] };
}

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, `${process.cwd()}/../../packages/db/drizzle`);
  db.insert(users)
    .values({ id: "user-1", name: "Fixture", passwordHash: "hash", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project-1",
      userId: "user-1",
      name: "Visual extraction",
      projectType: "comic_drama",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(novels)
    .values({
      id: "novel-1",
      projectId: "project-1",
      title: "站台尽头",
      createdAt: 1,
    })
    .run();
  return db;
}

function insertTask(db: MarkArtLandDb, id: string) {
  db.insert(tasks)
    .values({
      id,
      projectId: "project-1",
      type: "asset_extraction",
      state: "running",
      model: "fake-model",
      payload: {},
      createdAt: 1,
    })
    .run();
  return db.select().from(tasks).where(eq(tasks.id, id)).get()!;
}

describe("asset extraction worker", () => {
  let db: MarkArtLandDb;

  beforeEach(() => {
    db = makeDb();
  });

  it("reaches long-source tails, enriches aliases, keeps project usage unresolved and retries idempotently", async () => {
    db.insert(storyBible)
      .values({
        id: "bible-1",
        projectId: "project-1",
        novelId: "novel-1",
        structured: { props: ["天文星盘"] },
        content: "天文星盘是项目级世界设定，尚未决定出现在哪一集。",
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodes)
      .values({
        id: "episode-1",
        projectId: "project-1",
        episode: 1,
        name: "第一集",
        content: `${"前情推进。".repeat(50)}阿砚在末尾拾起裂纹怀表。`,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(assets)
      .values({
        id: "char-lin",
        projectId: "project-1",
        type: "character",
        name: "林砚",
        description: "existing",
        prompt: "manual prompt",
        generatedImagePath: "images/lin.png",
        structured: {
          visualSpec: {
            ...visualSpec("character", "林砚", ["阿砚"]),
            lockedFields: ["face"],
            face: "窄脸、右眼下泪痣",
          },
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = insertTask(db, "task-extract");
    const call = vi.fn(async (input: LlmCallInput) => {
      const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{
        chunkId: string;
        sourceType: string;
        episodeNumber: number | null;
        content: string;
      }>;
      const rows: unknown[] = [];
      for (const chunk of chunks) {
        if (chunk.content.includes("天文星盘")) {
          rows.push({
            type: "prop",
            canonicalName: "天文星盘",
            aliases: ["星盘"],
            description: "黄铜天文盘",
            prompt: "黄铜天文盘",
            episodes: [],
            sourceChunkIds: [chunk.chunkId],
            visualSpec: visualSpec("prop", "天文星盘", ["星盘"]),
          });
        }
        if (chunk.content.includes("裂纹怀表")) {
          rows.push(
            {
              type: "character",
              canonicalName: "阿砚",
              aliases: ["林砚"],
              description: "must not replace",
              prompt: "must not replace",
              episodes: [1],
              sourceChunkIds: [chunk.chunkId],
              visualSpec: {
                ...visualSpec("character", "阿砚", ["林砚"]),
                face: "错误圆脸",
                signatureMarks: ["银色耳骨夹"],
              },
            },
            {
              type: "prop",
              canonicalName: "裂纹怀表",
              aliases: [],
              description: "表盖有放射状裂纹",
              prompt: "裂纹怀表特写",
              episodes: [1],
              sourceChunkIds: [chunk.chunkId],
              visualSpec: { ...visualSpec("prop", "裂纹怀表"), geometry: "放射状裂纹" },
            },
          );
        }
      }
      return response(JSON.stringify(rows));
    });
    const llm: LlmClient = { call };
    const streamRegistry = createGenerationStreamRegistry({ retainMs: 60_000 });
    const options = {
      llm,
      enqueuePrompts: false,
      streamRegistry,
      sourceLimits: { maxChunkChars: 64, maxBatchChars: 128, contextChars: 12 },
    };

    await runAssetExtraction(db, null as never, task, undefined, options);
    await runAssetExtraction(db, null as never, task, undefined, options);

    const rows = db.select().from(assets).where(eq(assets.projectId, "project-1")).all();
    expect(rows.map((row) => row.name).sort()).toEqual(["天文星盘", "林砚", "裂纹怀表"]);
    const lin = rows.find((row) => row.id === "char-lin")!;
    const linSpec = readAssetVisualSpec(lin.structured);
    expect(lin.prompt).toBe("manual prompt");
    expect(lin.generatedImagePath).toBe("images/lin.png");
    expect(linSpec).toMatchObject({
      status: "available",
      value: { face: "窄脸、右眼下泪痣", signatureMarks: ["银色耳骨夹"] },
    });
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(2);
    expect(
      db
        .select()
        .from(scriptEpisodeAssets)
        .all()
        .some((join) => join.assetId === rows.find((row) => row.name === "天文星盘")?.id),
    ).toBe(false);
    const savedTask = db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    expect(savedTask.payload).toMatchObject({
      assetExtractionDiagnostics: {
        coverage: { splitSourceIds: ["episode-1"] },
        usageUnresolved: [{ canonicalName: "天文星盘" }],
      },
    });
    expect(call.mock.calls.length).toBeGreaterThan(2);
  });

  it("fails closed and records diagnostics when one alias identifies several assets", async () => {
    db.insert(scriptEpisodes)
      .values({
        id: "episode-1",
        projectId: "project-1",
        episode: 1,
        name: "第一集",
        content: "队长进入站台。",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(assets)
      .values(
        [
          ["char-a", "林砚"],
          ["char-b", "乔安"],
        ].map(([id, name]) => ({
          id: id!,
          projectId: "project-1",
          type: "character",
          name: name!,
          structured: { visualSpec: visualSpec("character", name!, ["队长"]) },
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    const task = insertTask(db, "task-ambiguous");
    const llm: LlmClient = {
      call: async (input) => {
        const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{ chunkId: string }>;
        return response(
          JSON.stringify([
            {
              type: "character",
              canonicalName: "队长",
              aliases: [],
              description: "",
              prompt: "",
              episodes: [1],
              sourceChunkIds: [chunks[0]!.chunkId],
              visualSpec: visualSpec("character", "队长"),
            },
          ]),
        );
      },
    };

    await expect(
      runAssetExtraction(db, null as never, task, undefined, {
        llm,
        enqueuePrompts: false,
        streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
      }),
    ).rejects.toThrow("ambiguous_identity");
    expect(db.select().from(assets).all()).toHaveLength(2);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload).toMatchObject({
      assetExtractionDiagnostics: {
        ambiguous: [{ canonicalName: "队长", candidateAssetIds: ["char-a", "char-b"] }],
      },
    });
  });

  it("records a code plus field paths, not a Zod JSON dump, when a visualSpec fails validation", async () => {
    db.insert(scriptEpisodes)
      .values({
        id: "episode-1",
        projectId: "project-1",
        episode: 1,
        name: "第一集",
        content: "林砚走进旧站台。",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = insertTask(db, "task-invalid-spec");
    const llm: LlmClient = {
      call: async (input) => {
        const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{ chunkId: string }>;
        return response(
          JSON.stringify([
            {
              type: "character",
              canonicalName: "林砚",
              aliases: [],
              description: "",
              prompt: "",
              episodes: [1],
              sourceChunkIds: [chunks[0]!.chunkId],
              visualSpec: { ...visualSpec("character", "林砚"), immutableTraits: [""] },
            },
          ]),
        );
      },
    };

    const error = await runAssetExtraction(db, null as never, task, undefined, {
      llm,
      enqueuePrompts: false,
      streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toBe(
      "asset_visual_spec_invalid:visualSpec.immutableTraits.0(min 1, got 0)",
    );
    expect(error?.message).not.toContain("too_small");
    const episode = db
      .select()
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.id, "episode-1"))
      .get();
    expect(episode?.errorReason).toBe(
      "asset_visual_spec_invalid:visualSpec.immutableTraits.0(min 1, got 0)",
    );
    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload).toMatchObject({
      assetExtractionDiagnostics: {
        validationIssues: [{ path: "visualSpec.immutableTraits.0", code: "too_small" }],
      },
    });
  });

  function insertEpisode() {
    db.insert(scriptEpisodes)
      .values({
        id: "episode-1",
        projectId: "project-1",
        episode: 1,
        name: "第一集",
        content: "林砚走进旧站台。",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  function rowText(input: LlmCallInput, spec: Record<string, unknown>) {
    const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{ chunkId: string }>;
    return JSON.stringify([
      {
        type: "character",
        canonicalName: "林砚",
        aliases: [],
        description: "",
        prompt: "",
        episodes: [1],
        sourceChunkIds: [chunks[0]!.chunkId],
        visualSpec: { ...visualSpec("character", "林砚"), ...spec },
      },
    ]);
  }

  async function runExtraction(taskId: string, llm: LlmClient) {
    const task = insertTask(db, taskId);
    const error = await runAssetExtraction(db, null as never, task, undefined, {
      llm,
      enqueuePrompts: false,
      streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );
    return { error, task: db.select().from(tasks).where(eq(tasks.id, taskId)).get()! };
  }

  it("writes code + field path + constraint for a too_big list, with no JSON dump", async () => {
    insertEpisode();
    const lockedFields = Array.from({ length: 80 }, (_, index) => `f${index}`);
    const { error } = await runExtraction("task-too-big", {
      call: async (input) => response(rowText(input, { lockedFields })),
    });
    expect(error?.message).toBe(
      "asset_visual_spec_invalid:visualSpec.lockedFields(max 64, got 80)",
    );
    expect(error?.message).not.toContain("[");
    expect(error?.message).not.toContain("too_big");
  });

  it("truncates an 80-item immutableTraits list, succeeds and records a warning", async () => {
    insertEpisode();
    const immutableTraits = Array.from({ length: 80 }, (_, index) => `特征${index}`);
    const { error, task } = await runExtraction("task-truncate", {
      call: async (input) => response(rowText(input, { immutableTraits })),
    });
    expect(error).toBeNull();
    expect(task.payload).toMatchObject({
      assetExtractionDiagnostics: {
        truncatedVisualLists: [
          {
            canonicalName: "林砚",
            path: "visualSpec.immutableTraits",
            originalCount: 80,
            keptCount: 64,
          },
        ],
      },
    });
  });

  it("retries a batch once when the model output is not JSON, then succeeds", async () => {
    insertEpisode();
    const call = vi.fn(async (input: LlmCallInput) =>
      call.mock.calls.length === 1
        ? response("抱歉，我无法按格式回答")
        : response(rowText(input, {})),
    );
    const { error, task } = await runExtraction("task-json-retry", { call });
    expect(error).toBeNull();
    expect(call).toHaveBeenCalledTimes(2);
    expect(task.payload).toMatchObject({ assetExtractionDiagnostics: { jsonParseRetries: 1 } });
  });

  it("fails with llm_output_json_invalid after two unparsable outputs", async () => {
    insertEpisode();
    const call = vi.fn(async () => response('[{"canonicalName": '));
    const { error, task } = await runExtraction("task-json-fail", { call });
    expect(call).toHaveBeenCalledTimes(2);
    expect(error?.message).toBe("llm_output_json_invalid");
    expect(task.payload).toMatchObject({
      assetExtractionDiagnostics: { jsonParseRetries: 1, jsonParseDetail: expect.any(String) },
    });
  });

  /** 一行资产，可指定任意 sourceChunkIds（含批次里不存在的 id）。 */
  function rowWithSources(canonicalName: string, sourceChunkIds: string[]) {
    return {
      type: "character",
      canonicalName,
      aliases: [],
      description: "",
      prompt: "",
      episodes: [1],
      sourceChunkIds,
      visualSpec: visualSpec("character", canonicalName),
    };
  }

  function firstChunkId(input: LlmCallInput) {
    const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{ chunkId: string }>;
    return chunks[0]!.chunkId;
  }

  it("drops unknown source chunk ids but keeps a row that still has a valid source", async () => {
    insertEpisode();
    const call = vi.fn(async (input: LlmCallInput) =>
      response(
        JSON.stringify([rowWithSources("林砚", ["extract-ghost000000", firstChunkId(input)])]),
      ),
    );
    const { error, task } = await runExtraction("task-unknown-partial", { call });
    expect(error).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
    expect(
      db
        .select()
        .from(assets)
        .all()
        .map((row) => row.name),
    ).toEqual(["林砚"]);
    expect(task.payload).toMatchObject({
      assetExtractionDiagnostics: {
        droppedUnknownSourceChunks: [{ canonicalName: "林砚", chunkId: "extract-ghost000000" }],
      },
    });
  });

  it("reruns the batch once when a row has no valid source chunk, then succeeds", async () => {
    insertEpisode();
    const call = vi.fn(async (input: LlmCallInput) =>
      call.mock.calls.length === 1
        ? response(JSON.stringify([rowWithSources("林砚", ["extract-ghost000000"])]))
        : response(rowText(input, {})),
    );
    const { error, task } = await runExtraction("task-unknown-rerun", { call });
    expect(error).toBeNull();
    expect(call).toHaveBeenCalledTimes(2);
    expect(task.payload).toMatchObject({ assetExtractionDiagnostics: { unknownChunkRetries: 1 } });
    expect(
      db
        .select()
        .from(assets)
        .all()
        .map((row) => row.name),
    ).toEqual(["林砚"]);
  });

  it("fails with the original code when the rerun still has a row without valid source", async () => {
    insertEpisode();
    const call = vi.fn(async () =>
      response(JSON.stringify([rowWithSources("林砚", ["extract-ghost000000"])])),
    );
    const { error, task } = await runExtraction("task-unknown-fail", { call });
    expect(call).toHaveBeenCalledTimes(2);
    expect(error?.message).toBe("asset_extract_unknown_source_chunk:extract-ghost000000");
    expect(task.payload).toMatchObject({ assetExtractionDiagnostics: { unknownChunkRetries: 1 } });
  });

  it("shares one rerun budget between JSON failure and unknown source chunks", async () => {
    insertEpisode();
    const call = vi.fn(async () =>
      call.mock.calls.length === 1
        ? response("抱歉，我无法按格式回答")
        : response(JSON.stringify([rowWithSources("林砚", ["extract-ghost000000"])])),
    );
    const { error } = await runExtraction("task-shared-budget", { call });
    expect(call).toHaveBeenCalledTimes(2);
    expect(error?.message).toBe("asset_extract_unknown_source_chunk:extract-ghost000000");
  });

  it("drops an alias owned by another asset, still succeeds and reports the conflict", async () => {
    db.insert(scriptEpisodes)
      .values({
        id: "episode-1",
        projectId: "project-1",
        episode: 1,
        name: "第一集",
        content: "两人在咖啡馆见面，窗外是白屿画室。",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(assets)
      .values({
        id: "scene-studio",
        projectId: "project-1",
        type: "scene",
        name: "白屿画室",
        structured: { visualSpec: visualSpec("scene", "白屿画室", ["画室"]) },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = insertTask(db, "task-conflict");
    const llm: LlmClient = {
      call: async (input) => {
        const chunks = JSON.parse(String(input.messages[0]?.content)) as Array<{ chunkId: string }>;
        return response(
          JSON.stringify([
            {
              type: "scene",
              canonicalName: "咖啡馆",
              aliases: ["画室", "街角咖啡馆"],
              description: "临街咖啡馆",
              prompt: "临街咖啡馆",
              episodes: [1],
              sourceChunkIds: [chunks[0]!.chunkId],
              visualSpec: visualSpec("scene", "咖啡馆", ["画室"]),
            },
          ]),
        );
      },
    };

    await runAssetExtraction(db, null as never, task, undefined, {
      llm,
      enqueuePrompts: false,
      streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
    });

    const cafe = db
      .select()
      .from(assets)
      .all()
      .find((row) => row.name === "咖啡馆")!;
    expect(cafe).toBeDefined();
    const cafeSpec = readAssetVisualSpec(cafe.structured);
    expect(cafeSpec).toMatchObject({
      status: "available",
      value: { aliases: ["街角咖啡馆"] },
    });
    const savedTask = db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
    expect(savedTask.payload).toMatchObject({
      assetExtractionDiagnostics: {
        identityConflicts: [
          {
            canonicalName: "咖啡馆",
            conflictingName: "画室",
            existingAssetId: "scene-studio",
            existingAssetName: "白屿画室",
            resolution: "alias_dropped",
          },
        ],
      },
    });
  });
});
