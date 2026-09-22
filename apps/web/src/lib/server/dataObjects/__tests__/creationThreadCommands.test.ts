import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequests,
  mediaAssetVersions,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { MINIMAX_GENERATION_PROFILES, MINIMAX_H3_GENERATION_PROFILE } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { assertCreationScopeAccess } from "../../creationScopeGuard";
import {
  createCreationThread,
  deriveAutoTitle,
  forkCreationThread,
  getCreationThreadForUser,
  listCreationThreads,
  patchCreationThread,
  resolveCreationScope,
  softDeleteCreationThread,
  touchThreadOnSubmission,
} from "../creationThreadCommands";
import {
  appendGenerationEvent,
  createGenerationRequest,
  getGenerationRequestForUser,
  listGenerationEvents,
} from "../generationRequestCommands";

// __tests__/ → dataObjects → server → lib → src → web → apps → 仓库根：7 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../../packages/db/drizzle", import.meta.url),
);

const T0 = 1_700_000_000_000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seedUserAndProject(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "P2", createdAt: T0, updatedAt: T0 },
    ])
    .run();
}

function seedMediaVersion(db: MarkArtLandDb, id: string): void {
  db.insert(mediaAssetVersions)
    .values({
      id,
      ownerUserId: "usr_1",
      dataRef: `images/${id}.png`,
      sha256: `sha-${id}`,
      byteLength: 10,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: T0,
    })
    .run();
}

function videoRecipeInput(overrides: Record<string, unknown> = {}) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "A lantern drifting over a night harbour" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: "768P",
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    ...overrides,
  };
}

function availability() {
  return [{ providerId: "hailuo-minimax", state: "connected" as const }];
}

describe("creation scope/thread commands (T019)", () => {
  it("resolves one stable private scope per user and creates threads under it", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const first = resolveCreationScope(db, "usr_1", { kind: "private" });
    const second = resolveCreationScope(db, "usr_1", { kind: "private" });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) expect(first.value.id).toBe(second.value.id);

    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
    });
    expect(thread.ok).toBe(true);
    if (thread.ok) {
      expect(thread.value.scopeKind).toBe("private");
      expect(thread.value.projectId).toBeNull();
    }
    db.$client.close();
  });

  it("resolves the project scope for an authorized project and forbids foreign users", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const owner = resolveCreationScope(db, "usr_1", { kind: "project", projectId: "prj_1" });
    expect(owner.ok).toBe(true);
    const foreign = assertCreationScopeAccess(db, "usr_2", owner.ok ? owner.value.id : "missing");
    expect(foreign).toEqual({ ok: false, reason: "not_found" });
    const member = assertCreationScopeAccess(db, "usr_1", owner.ok ? owner.value.id : "missing");
    expect(member.ok).toBe(true);
    db.$client.close();
  });

  it("keeps thread scope immutable and records fork lineage on a new thread", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const source = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!source.ok) throw new Error("source thread failed");
    const fork = forkCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
      sourceThreadId: source.value.id,
    });
    expect(fork.ok).toBe(true);
    if (fork.ok) {
      expect(fork.value.id).not.toBe(source.value.id);
      expect(fork.value.forkedFromThreadId).toBe(source.value.id);
    }
    const reloaded = getCreationThreadForUser(db, "usr_1", source.value.id);
    if (reloaded.ok) expect(reloaded.value.forkedFromThreadId).toBeNull();
    db.$client.close();
  });

  it("orders threads by lastSubmittedAt desc with a stable cursor and search", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const a = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
      title: "harbour night",
    });
    const b = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
      title: "dragon flight",
    });
    if (!a.ok || !b.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, a.value.id, "first prompt", T0 + 10);
    touchThreadOnSubmission(db, b.value.id, "second prompt", T0 + 20);
    const page1 = listCreationThreads(db, { userId: "usr_1", limit: 1 });
    expect(page1.ok).toBe(true);
    if (page1.ok) {
      expect(page1.value.items[0]?.id).toBe(b.value.id);
      expect(page1.value.nextCursor).toContain(`${T0 + 20}:`);
      const page2 = listCreationThreads(db, {
        userId: "usr_1",
        limit: 10,
        cursor: page1.value.nextCursor ?? undefined,
      });
      if (page2.ok) expect(page2.value.items[0]?.id).toBe(a.value.id);
    }
    const search = listCreationThreads(db, { userId: "usr_1", limit: 10, query: "dragon" });
    if (search.ok) expect(search.value.items.map((item) => item.id)).toEqual([b.value.id]);
    db.$client.close();
  });

  it("lets users rename (locking the title) and soft-delete; hides foreign threads", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "auto title candidate", T0 + 1);
    const auto = getCreationThreadForUser(db, "usr_1", thread.value.id);
    if (auto.ok) expect(auto.value.title).toBe("auto title candidate");
    const renamed = patchCreationThread(db, "usr_1", thread.value.id, { title: "my own title" });
    if (renamed.ok) expect(renamed.value.titleSource).toBe("user");
    // Auto titling must never overwrite a user title.
    touchThreadOnSubmission(db, thread.value.id, "later prompt", T0 + 2);
    const after = getCreationThreadForUser(db, "usr_1", thread.value.id);
    if (after.ok) expect(after.value.title).toBe("my own title");
    const deleted = softDeleteCreationThread(db, "usr_1", thread.value.id);
    expect(deleted.ok).toBe(true);
    const list = listCreationThreads(db, { userId: "usr_1", limit: 10 });
    if (list.ok) expect(list.value.items).toHaveLength(0);
    // Cross-user reads collapse to not-found.
    const foreign = getCreationThreadForUser(db, "usr_2", thread.value.id);
    expect(foreign.ok).toBe(false);
    db.$client.close();
  });

  it("derives readable auto titles and leaves topic-less prompts untitled", () => {
    // Plain prompts pass through (whitespace-collapsed, capped at 80 chars).
    expect(deriveAutoTitle("画一只   在月光下奔跑的狼")).toBe("画一只 在月光下奔跑的狼");
    expect(deriveAutoTitle("x".repeat(120))).toBe("x".repeat(80));
    // Composer noise never becomes the title.
    expect(deriveAutoTitle("# 画一只狼")).toBe("画一只狼");
    expect(deriveAutoTitle("@[asset:med_1] 画一只狼")).toBe("画一只狼");
    expect(deriveAutoTitle("画一只和 @图2 一样的狼")).toBe("画一只和 一样的狼");
    // Topic-less prompts stay untitled (async LLM naming fills them later).
    expect(deriveAutoTitle("#94e1")).toBe("");
    expect(deriveAutoTitle("#94e1ff")).toBe("");
    expect(deriveAutoTitle("。。。")).toBe("");
    expect(deriveAutoTitle("   ")).toBe("");
    // A topic-less first submission leaves the auto slot empty instead of
    // storing the raw fragment as the title.
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);
    const untitled = getCreationThreadForUser(db, "usr_1", thread.value.id);
    if (untitled.ok) {
      expect(untitled.value.title).toBe("");
      expect(untitled.value.titleSource).toBe("auto");
    }
    // The next real prompt still titles the thread.
    touchThreadOnSubmission(db, thread.value.id, "画一只在月光下奔跑的狼", T0 + 2);
    const titled = getCreationThreadForUser(db, "usr_1", thread.value.id);
    if (titled.ok) expect(titled.value.title).toBe("画一只在月光下奔跑的狼");
    db.$client.close();
  });
});

describe("generation request commands (T021)", () => {
  it("freezes recipe, inputs, attempt and event atomically on first submission", () => {
    const db = makeDb();
    seedUserAndProject(db);
    seedMediaVersion(db, "mv_1");
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_1",
      recipe: videoRecipeInput(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.reused).toBe(false);
    expect(outcome.chosenProfile?.modelName).toBe("MiniMax-H3");
    const request = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.id, outcome.requestId))
      .get();
    expect(request?.state).toBe("accepted");
    expect(request?.recipeHash).toBe(outcome.recipeHash);
    const attempt = db
      .select()
      .from(generationAttempts)
      .where(eq(generationAttempts.requestId, outcome.requestId))
      .get();
    expect(attempt?.ordinal).toBe(0);
    expect(attempt?.state).toBe("created");
    const events = db
      .select()
      .from(generationEvents)
      .where(eq(generationEvents.requestId, outcome.requestId))
      .all();
    expect(events.map((event) => event.type)).toEqual(["accepted"]);
    db.$client.close();
  });

  it("replays the same idempotency key with the same content and 409s different content", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const first = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_same",
      recipe: videoRecipeInput(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(first.ok).toBe(true);
    const replay = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_same",
      recipe: videoRecipeInput(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(replay.ok).toBe(true);
    if (replay.ok && first.ok) {
      expect(replay.reused).toBe(true);
      expect(replay.requestId).toBe(first.requestId);
    }
    const conflicting = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_same",
      recipe: videoRecipeInput({ prompt: { text: "A different prompt entirely" } }),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(conflicting).toEqual({ ok: false, kind: "idempotency_conflict" });
    const count = db
      .select()
      .from(generationRequests)
      .where(eq(generationRequests.threadId, thread.value.id))
      .all();
    expect(count).toHaveLength(1);
    db.$client.close();
  });

  it("rejects illegal combinations from the frozen capability registry", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const silent = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_silent",
      recipe: videoRecipeInput({
        output: {
          video: {
            durationSec: 8,
            aspect: "16:9",
            resolution: "768P",
            frameRatePolicy: "provider_native",
            audioIntent: "silent",
            format: "mp4",
          },
        },
      }),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(silent.ok).toBe(false);
    if (!silent.ok && silent.kind === "capability_conflict") {
      const codes = silent.conflicts.conflicts.flatMap(
        (entry: { conflicts: Array<{ code: string }> }) =>
          entry.conflicts.map((conflict) => conflict.code),
      );
      expect(codes).toContain("audio_output_unsupported");
    }
    db.$client.close();
  });

  it("freezes input versions with their hash and rejects missing or foreign versions", () => {
    const db = makeDb();
    seedUserAndProject(db);
    seedMediaVersion(db, "mv_ok");
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const withInput = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_input",
      recipe: videoRecipeInput({
        mode: "first",
        inputs: [
          { mediaVersionId: "mv_ok", role: "first_frame", ordinal: 0, frozenHash: "client-hash" },
        ],
        output: {
          video: {
            durationSec: 8,
            aspect: "adaptive",
            resolution: "768P",
            frameRatePolicy: "provider_native",
            audioIntent: "native",
            format: "mp4",
          },
        },
      }),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(withInput.ok).toBe(true);
    if (withInput.ok) {
      const frozen = db
        .select()
        .from(generationRequestInputs)
        .where(
          and(
            eq(generationRequestInputs.requestId, withInput.requestId),
            eq(generationRequestInputs.role, "first_frame"),
          ),
        )
        .get();
      // The client hash is ignored: the frozen value comes from the version row.
      expect(frozen?.frozenHash).toBe("sha-mv_ok");
      expect(frozen?.sourceScopeId).toBe(withInput.scopeId);
    }
    const missing = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_missing",
      recipe: videoRecipeInput({
        mode: "first",
        inputs: [{ mediaVersionId: "mv_ghost", role: "first_frame", ordinal: 0, frozenHash: "x" }],
        output: {
          video: {
            durationSec: 8,
            aspect: "adaptive",
            resolution: "768P",
            frameRatePolicy: "provider_native",
            audioIntent: "native",
            format: "mp4",
          },
        },
      }),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    expect(missing).toEqual({
      ok: false,
      kind: "input_version_missing",
      mediaVersionId: "mv_ghost",
    });
    db.$client.close();
  });

  it("keeps foreign requests invisible and appends events with monotonic sequences", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_events",
      recipe: videoRecipeInput(),
      capabilityProfiles: MINIMAX_GENERATION_PROFILES,
      availability: availability(),
    });
    if (!outcome.ok) throw new Error("submission failed");
    appendGenerationEvent(db, outcome.requestId, "queued", {});
    appendGenerationEvent(db, outcome.requestId, "running", {});
    const events = listGenerationEvents(db, "usr_1", outcome.requestId);
    expect(events.ok && events.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    const resumed = listGenerationEvents(db, "usr_1", outcome.requestId, 1);
    expect(resumed.ok && resumed.events.map((event) => event.seq)).toEqual([2, 3]);
    const foreign = getGenerationRequestForUser(db, "usr_2", outcome.requestId);
    expect(foreign.ok).toBe(false);
    db.$client.close();
  });

  it("locks the private profile into the H3-first resolver path deterministically", () => {
    const db = makeDb();
    seedUserAndProject(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    const outcome = createGenerationRequest(db, {
      userId: "usr_1",
      threadId: thread.value.id,
      clientRequestId: "crq_h3",
      recipe: videoRecipeInput(),
      capabilityProfiles: [MINIMAX_H3_GENERATION_PROFILE],
      availability: availability(),
    });
    if (!outcome.ok) throw new Error("submission failed");
    expect(outcome.chosenProfile?.providerId).toBe("hailuo-minimax");
    const trace = outcome.resolverTrace as Array<{ stage: string; outcome: string }>;
    expect(trace.some((entry) => entry.outcome === "selected")).toBe(true);
    db.$client.close();
  });
});
