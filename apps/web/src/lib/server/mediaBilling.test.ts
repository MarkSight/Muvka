import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount, balance, reserveCredits } from "./commerce";
import { encodeModelRef } from "./llm";
import { recoverVideoRemoteResults } from "./videoRemoteRecovery";
import { runImageGeneration, runTtsGeneration, runVideoGeneration } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

/** Fake provider HTTP surface shared by every test in this file. */
const fakeProvider = {
  requests: [] as { url: string; method: string }[],
  submitStatus: 200,
  pollResult: { status: "succeeded", url: "http://fake.provider.test/files/result.bin" } as Record<
    string,
    unknown
  > | null,
};

async function routeToFakeProvider(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  fakeProvider.requests.push({ url: String(url), method });
  if (method === "POST" && url.endsWith("/v1/images/generations")) {
    if (fakeProvider.submitStatus !== 200) {
      return new Response("bad key", { status: fakeProvider.submitStatus });
    }
    return Response.json({ id: "img-job-1" });
  }
  if (method === "POST" && url.endsWith("/v1/videos/generations")) {
    if (fakeProvider.submitStatus !== 200) {
      return new Response("bad key", { status: fakeProvider.submitStatus });
    }
    return Response.json({ id: "vid-job-1" });
  }
  if (method === "GET" && url.includes("/tasks/")) {
    if (fakeProvider.pollResult === null) return Response.json({ status: "running" });
    return Response.json(fakeProvider.pollResult);
  }
  if (method === "POST" && url.endsWith("/v1/audio/speech")) {
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: fakeProvider.submitStatus,
      headers: { "content-type": "audio/mpeg" },
    });
  }
  if (url.startsWith("http://fake.provider.test/files/")) {
    return new Response(new Uint8Array([9, 9, 9]), {
      headers: { "content-type": "application/octet-stream" },
    });
  }
  return new Response("not found", { status: 404 });
}

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => routeToFakeProvider(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit & { purpose?: string }) =>
    routeToFakeProvider(String(url), init),
}));

const isolatedDataRoot = mkdtempSync(join(tmpdir(), "markartland-media-billing-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;

beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = isolatedDataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(isolatedDataRoot, { recursive: true, force: true });
});

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_a", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values(
      (["generic-image", "generic-video", "generic-tts"] as const).map((providerId) => ({
        id: `pcf_${providerId}`,
        providerId,
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "http://fake.provider.test" },
        enabledModels: [],
      })),
    )
    .run();
  db.insert(settings)
    .values({
      key: "commerce.config.v1",
      value: JSON.stringify({
        ...DEFAULT_COMMERCE_CONFIG,
        tariffs: [
          {
            providerId: "generic-image",
            model: "default",
            kind: "image",
            unit: "image",
            creditsPerUnit: 1,
          },
          {
            providerId: "generic-video",
            model: "first-frame-default",
            kind: "video",
            unit: "second",
            creditsPerUnit: 1,
          },
          {
            providerId: "generic-tts",
            model: "default-tts",
            kind: "tts",
            unit: "character",
            creditsPerUnit: 1,
          },
        ],
      }),
    })
    .run();
  return db;
}

function seedBalance(db: ReturnType<typeof makeDb>, target: number) {
  adjustAccount(db, "usr_admin", {
    userId: "usr_a",
    tier: "free",
    targetBalance: target,
    expiresAt: null,
    reason: "test seed",
    requestId: `seed-balance-${target}`,
  });
}

function ledger(db: ReturnType<typeof makeDb>) {
  // rowid = insertion order (created_at ties within the same millisecond).
  return db.$client
    .prepare("SELECT kind, delta, reference FROM credit_ledger ORDER BY rowid")
    .all() as { kind: string; delta: number; reference: string }[];
}

function fakeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    projectId: "prj_1",
    type: "asset_image",
    state: "running",
    payload: {},
    relatedObject: { id: "ast_1" },
    model: null,
    createdAt: 1,
    ...overrides,
  } as unknown as TaskRow;
}

beforeEach(() => {
  fakeProvider.requests = [];
  fakeProvider.submitStatus = 200;
  fakeProvider.pollResult = {
    status: "succeeded",
    url: "http://fake.provider.test/files/result.bin",
  };
});

describe("media credit wiring over real workers and a fake provider (D-007/D-008)", () => {
  it("bills one image at its actual count through runImageGeneration", async () => {
    const db = makeDb();
    seedBalance(db, 1000);
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "prop",
        name: "sword",
        prompt: "a bronze sword",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = fakeTask({
      id: "task_img",
      model: encodeModelRef("generic-image", "default"),
    });

    await runImageGeneration(db, task, "asset");

    const row = db.select().from(assets).get()! as typeof assets.$inferSelect;
    expect(row.generatedImagePath).toContain("storage/images/");
    expect(fakeProvider.requests.some((r) => r.url.endsWith("/v1/images/generations"))).toBe(true);
    const rows = ledger(db);
    expect(rows.map((r) => r.kind)).toEqual(["admin_adjustment", "reserve", "settle"]);
    expect(rows[1]!.reference).toBe("image:task_img:reserve");
    expect(1000 - balance(db, "usr_a")).toBe(1);
  });

  it("refuses the image dispatch before any network call when the balance is insufficient", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "prop",
        name: "sword",
        prompt: "a bronze sword",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = fakeTask({
      id: "task_img",
      model: encodeModelRef("generic-image", "default"),
    });

    await expect(runImageGeneration(db, task, "asset")).rejects.toThrow(/insufficient_credits/);

    expect(fakeProvider.requests).toEqual([]);
  });

  it("bills each video shot separately with its own stable idempotent reference", async () => {
    const db = makeDb();
    seedBalance(db, 1000);
    db.insert(videoTracks)
      .values({
        id: "vt_1",
        projectId: "prj_1",
        order: 0,
        prompt:
          "PER_SHOT_PROMPT_V1\n[SHOT 1 duration=4]\nshot one\n[/SHOT 1]\n[SHOT 2 duration=6]\nshot two\n[/SHOT 2]",
        durationSec: 10,
        model: encodeModelRef("generic-video", "first-frame-default"),
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = fakeTask({
      id: "task_vid",
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "vt_1" },
      model: null,
    });

    // The multi-shot composite tail needs ffmpeg, which this environment has
    // not — the per-shot billing below completes before that step.
    await expect(runVideoGeneration(db, task)).rejects.toThrow(/ffmpeg|last_frame/);

    const rows = ledger(db).filter((r) => r.kind === "reserve");
    expect(rows.map((r) => r.reference)).toEqual([
      "video:task_vid:shot:0:reserve",
      "video:task_vid:shot:1:reserve",
    ]);
    // 4s + 6s at 1 credit/second, billed per the duration actually sent.
    expect(1000 - balance(db, "usr_a")).toBe(10);
  });

  it("recovers a submitted video and settles the ORIGINAL reservation without re-charging", async () => {
    const db = makeDb();
    seedBalance(db, 1000);
    db.insert(videoTracks)
      .values({
        id: "vt_1",
        projectId: "prj_1",
        order: 0,
        prompt: "recover me",
        durationSec: 5,
        model: encodeModelRef("generic-video", "first-frame-default"),
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    // Simulate a dispatch that reserved and then lost its outcome (server
    // restart): pending reservation `video:task_r:shot:0` for 5 seconds.
    const reservation = reserveCredits(db, {
      projectId: "prj_1",
      providerId: "generic-video",
      model: "first-frame-default",
      kind: "video",
      personal: false,
      requestId: "video:task_r:shot:0",
      maxUnits: 5,
      taskId: "task_r",
    });
    expect(reservation).not.toBeNull();
    db.$client
      .prepare(
        "INSERT INTO video_candidates (id,project_id,track_id,task_id,state,duration_sec,remote_provider_id,remote_model,remote_job_id,billing_reference,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        "cnd_r",
        "prj_1",
        "vt_1",
        "task_r",
        "remote_pending",
        5,
        "generic-video",
        "first-frame-default",
        "vid-job-9",
        "video:task_r:shot:0",
        1,
      );

    const outcome = await recoverVideoRemoteResults(db);

    expect(outcome.recovered).toBe(1);
    const rows = ledger(db).filter((r) => r.reference.startsWith("video:task_r:shot:0"));
    expect(rows.map((r) => r.kind)).toEqual(["reserve", "settle"]);
    // Original quote = 5 seconds at the original rate; balance already
    // reflected the reservation, so the settle refunds nothing.
    expect(balance(db, "usr_a")).toBe(995);
    // Running recovery again must NOT charge twice.
    await recoverVideoRemoteResults(db);
    expect(ledger(db).filter((r) => r.kind === "reserve")).toHaveLength(1);
  });

  it("bills TTS per character through runTtsGeneration", async () => {
    const db = makeDb();
    seedBalance(db, 1000);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        order: 0,
        subtitle: "你好世界",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const task = fakeTask({
      id: "task_tts",
      type: "storyboard_tts",
      relatedObject: { kind: "storyboard", id: "sb_1" },
      model: encodeModelRef("generic-tts", "default-tts"),
    });

    await runTtsGeneration(db, task);

    const board = db.select().from(storyboards).get()! as typeof storyboards.$inferSelect;
    expect(board.audioState).toBe("succeeded");
    expect(fakeProvider.requests.some((r) => r.url.endsWith("/v1/audio/speech"))).toBe(true);
    // Four characters at 1 credit/character.
    expect(1000 - balance(db, "usr_a")).toBe(4);
    const rows = ledger(db);
    expect(rows.map((r) => r.kind)).toEqual(["admin_adjustment", "reserve", "settle"]);
    expect(rows[1]!.reference).toBe("tts:task_tts:sb_1:reserve");
  });
});
