import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserQuestion } from "@muvka/agent";
import type { MuvkaDb } from "@muvka/db";
import type { TaskCenter as TaskCenterType } from "@muvka/tasks";
/**
 * 删除会话的进程内收尾守卫：`evictAgentSessionRuntime` 必须停掉缓存里的空闲维护计时器并摘缓存（D-1011）。
 * 同文件还守会话列表项的 turn 摘要：列表只有 `agentConversations.ts` 一份实现。
 *
 * 为什么用真实模块：要验证的是 `sessions` 缓存里那个 LiveAgentSession 的 `idle.stop()` 真的被调——
 * 只有 `getAgentSession` 造出的真实缓存条目才能观察到。计时器若不停，已删除的会话仍会在空闲
 * 阈值后发起真实的 LLM 压缩/预热调用。
 *
 * Data Root 必须在 agent/audit owner 首次加载前隔离，防止测试触及真实用户归档；因此除 vitest
 * 与 node 内置模块外（type-only import 运行时不加载）全部走顶层 await 动态 import——静态
 * import 会在环境变量设置前执行模块初始化，而 `vi.hoisted` 里放动态 import 会触发 vitest
 * 转换的初始化顺序缺陷。
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTranscriptTurn } from "./agentTranscript";

const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = mkdtempSync(join(tmpdir(), "agent-conversation-delete-"));

const { TaskCenter } = await import("@muvka/tasks");
const { createDb, projects, runMigrations, users } = await import("@muvka/db");
const { AgentSessionNotFoundError, evictAgentSessionRuntime, getAgentSession, saveAgentSession } =
  await import("./agent");
const {
  createAgentConversation,
  deleteAgentConversation,
  listAgentConversations,
  saveAgentTranscriptRow,
} = await import("./agentConversations");

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const serverGlobal = globalThis as unknown as {
  __muvka?: { db: MuvkaDb; taskCenter: TaskCenterType };
};
const previousServerContext = serverGlobal.__muvka;

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  serverGlobal.__muvka = { db, taskCenter: new TaskCenter(db, { pollMs: 100_000 }) };
  return db;
}

afterEach(() => {
  serverGlobal.__muvka?.db.$client.close();
  serverGlobal.__muvka = undefined;
});

afterAll(() => {
  serverGlobal.__muvka = previousServerContext;
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
});

function seedProject(db: MuvkaDb) {
  db.insert(users)
    .values({
      id: "usr_del",
      name: "Delete User",
      passwordHash: "hash",
      locale: "zh",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_del",
      userId: "usr_del",
      name: "Delete Project",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("evictAgentSessionRuntime 缓存回收", () => {
  it("停空闲维护计时器并摘进程内缓存，不碰库行", () => {
    const db = makeDb();
    seedProject(db);

    const { session, idle } = getAgentSession("prj_del");
    saveAgentSession("prj_del", session.sessionId, { makeActive: true });
    // 计时器已武装：若回收不停表，空闲阈值一到就会对已删除的会话发起真实 LLM 维护。
    idle.touch();
    const stopSpy = vi.spyOn(idle, "stop");

    expect(deleteAgentConversation("prj_del", session.sessionId)).toBe(true);
    expect(evictAgentSessionRuntime("prj_del", session.sessionId)).toBeUndefined();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    // 缓存条目已摘除：落库行也没了，同 id 再取按「会话不存在」拒绝。
    expect(() => getAgentSession("prj_del", session.sessionId)).toThrow(AgentSessionNotFoundError);
  });

  it("缓存里同 id 但属于别的项目的会话不动", () => {
    const db = makeDb();
    seedProject(db);

    const { session, idle } = getAgentSession("prj_del");
    saveAgentSession("prj_del", session.sessionId, { makeActive: true });
    const stopSpy = vi.spyOn(idle, "stop");

    evictAgentSessionRuntime("prj_other", session.sessionId);
    expect(stopSpy).not.toHaveBeenCalled();
    expect(getAgentSession("prj_del", session.sessionId).session).toBe(session);
  });
});

describe("会话列表 turn 摘要", () => {
  const question = { id: "q1", question: "继续吗？", choices: [] };
  const snapshot = (
    turn: AgentTranscriptTurn | null,
    pendingUserQuestion: UserQuestion | null,
  ) => ({
    version: 1 as const,
    messages: [],
    pendingUserQuestion,
    turn,
    revision: 1,
  });

  it("没有轮次的新会话 turn 为 null", () => {
    const db = makeDb();
    seedProject(db);
    createAgentConversation("prj_del");
    expect(listAgentConversations("prj_del")[0]?.turn).toBeNull();
  });

  it("终态轮次给出 id、state、finishedAt，pending 为 null", () => {
    const db = makeDb();
    seedProject(db);
    const id = createAgentConversation("prj_del");
    saveAgentTranscriptRow(
      "prj_del",
      id,
      snapshot({ id: "t1", state: "completed", startedAt: 5, finishedAt: 9 }, null),
    );
    expect(listAgentConversations("prj_del")[0]?.turn).toEqual({
      id: "t1",
      state: "completed",
      finishedAt: 9,
      pending: null,
    });
  });

  it("waiting_input 有待答问题时 pending 为 question，否则为 approval", () => {
    const db = makeDb();
    seedProject(db);
    const asking = createAgentConversation("prj_del");
    saveAgentTranscriptRow(
      "prj_del",
      asking,
      snapshot({ id: "t2", state: "waiting_input", startedAt: 5 }, question),
    );
    const approving = createAgentConversation("prj_del");
    saveAgentTranscriptRow(
      "prj_del",
      approving,
      snapshot({ id: "t3", state: "waiting_input", startedAt: 6 }, null),
    );
    const byId = new Map(listAgentConversations("prj_del").map((item) => [item.id, item.turn]));
    expect(byId.get(asking)).toMatchObject({
      state: "waiting_input",
      pending: "question",
      finishedAt: null,
    });
    expect(byId.get(approving)).toMatchObject({ state: "waiting_input", pending: "approval" });
  });
});
