import { fileURLToPath } from "node:url";
import type { LlmClient, LlmResponse } from "@markartland/agent";
import { type MarkArtLandDb, createDb, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { generateThreadTitle, scheduleThreadTitleGeneration } from "../../creationThreadTitle";
import {
  createCreationThread,
  getCreationThreadForUser,
  patchCreationThread,
  touchThreadOnSubmission,
} from "../creationThreadCommands";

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

function seedUser(db: MarkArtLandDb): void {
  db.insert(users)
    .values([{ id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 }])
    .run();
}

function scriptedClient(
  text: string | (() => Promise<string>),
  calls?: { count: number; prompts: string[] },
): LlmClient {
  return {
    async call(input) {
      if (calls) {
        calls.count += 1;
        const first = input.messages[0];
        calls.prompts.push(typeof first?.content === "string" ? first.content : "");
      }
      const resolved = typeof text === "function" ? await text() : text;
      const response: LlmResponse = {
        text: resolved,
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5 },
        finishReason: "stop",
      };
      return response;
    },
  };
}

async function titleOf(
  db: MarkArtLandDb,
  threadId: string,
): Promise<{ title: string; titleSource: string }> {
  const thread = getCreationThreadForUser(db, "usr_1", threadId);
  if (!thread.ok) throw new Error("thread read failed");
  return { title: thread.value.title, titleSource: thread.value.titleSource };
}

describe("generateThreadTitle (async auto naming)", () => {
  it("fills an empty auto title from the model and sanitizes decorations", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    // A topic-less prompt left the heuristic slot empty.
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);

    const calls = { count: 0, prompts: [] as string[] };
    await generateThreadTitle(db, thread.value.id, {
      promptText: "#94e1",
      llm: scriptedClient("“颜色测试”", calls),
    });

    expect(calls.count).toBe(1);
    // The namer sees the raw prompt, not the stripped one — it decides.
    expect(calls.prompts[0]).toBe("#94e1");
    const { title, titleSource } = await titleOf(db, thread.value.id);
    expect(title).toBe("颜色测试");
    expect(titleSource).toBe("auto");
    db.$client.close();
  });

  it("strips labels/quotes and keeps the first line of multi-line output", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "###", T0 + 1);

    await generateThreadTitle(db, thread.value.id, {
      promptText: "###",
      llm: scriptedClient('标题："月光下的狼"\n希望有帮助'),
    });
    const { title } = await titleOf(db, thread.value.id);
    expect(title).toBe("月光下的狼");
    db.$client.close();
  });

  it("never overwrites a user rename that landed while the job was in flight", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);
    const renamed = patchCreationThread(db, "usr_1", thread.value.id, { title: "我的会话" });
    if (!renamed.ok) throw new Error("rename failed");

    const calls = { count: 0, prompts: [] as string[] };
    await generateThreadTitle(db, thread.value.id, {
      promptText: "#94e1",
      llm: scriptedClient("颜色测试", calls),
    });
    expect(calls.count).toBe(0);
    const { title, titleSource } = await titleOf(db, thread.value.id);
    expect(title).toBe("我的会话");
    expect(titleSource).toBe("user");
    db.$client.close();
  });

  it("is a no-op when the heuristic already titled the thread", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "画一只在月光下奔跑的狼", T0 + 1);

    const calls = { count: 0, prompts: [] as string[] };
    await generateThreadTitle(db, thread.value.id, {
      promptText: "画一只在月光下奔跑的狼",
      llm: scriptedClient("月光下的狼", calls),
    });
    expect(calls.count).toBe(0);
    const { title } = await titleOf(db, thread.value.id);
    expect(title).toBe("画一只在月光下奔跑的狼");
    db.$client.close();
  });

  it("leaves the thread untitled when no text model is configured", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);

    // No provider configs seeded: model resolution throws and must be swallowed
    // (no deps.llm — the production path resolves the model itself).
    await generateThreadTitle(db, thread.value.id, { promptText: "#94e1" });
    const { title } = await titleOf(db, thread.value.id);
    expect(title).toBe("");
    db.$client.close();
  });

  it("ignores empty model output and empty prompts", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);

    await generateThreadTitle(db, thread.value.id, {
      promptText: "#94e1",
      llm: scriptedClient("\n\n  \n"),
    });
    let { title } = await titleOf(db, thread.value.id);
    expect(title).toBe("");

    await generateThreadTitle(db, thread.value.id, {
      promptText: "   ",
      llm: scriptedClient("颜色测试"),
    });
    ({ title } = await titleOf(db, thread.value.id));
    expect(title).toBe("");
    db.$client.close();
  });

  it("scheduleThreadTitleGeneration swallows model failures", async () => {
    const db = makeDb();
    seedUser(db);
    const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
    if (!thread.ok) throw new Error("thread setup failed");
    touchThreadOnSubmission(db, thread.value.id, "#94e1", T0 + 1);

    const failing: LlmClient = {
      call: async () => {
        throw new Error("provider down");
      },
    };
    scheduleThreadTitleGeneration(db, thread.value.id, { promptText: "#94e1", llm: failing });
    // Let the rejected promise settle; an unhandled rejection would fail the run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { title } = await titleOf(db, thread.value.id);
    expect(title).toBe("");
    db.$client.close();
  });
});
