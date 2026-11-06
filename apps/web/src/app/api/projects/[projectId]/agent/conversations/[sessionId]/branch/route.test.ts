/**
 * 会话分支路由（D-1010）：成功 201 并设为活跃，不可用点 409 带 reason，跨项目 404。
 *
 * 为什么用真实内存库与真实 `branchAgentSession`：切点、两域边界与活跃指针都由复制契约落库，
 * 路由只做鉴权、校验与协议映射，必须在库里观察「新会话存在且是活跃会话、源会话不变」。
 * Data Root 隔离在 R: / `CALLIOPE_TEMP_ROOT` 下，归档目录不会触及真实用户数据。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type MuvkaDb, agentSessions, createDb, projects, runMigrations, users } from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/W18";
  return { base, db: null as unknown };
});

const dataRoot = (() => {
  mkdirSync(h.base, { recursive: true });
  return mkdtempSync(join(h.base, "branch-"));
})();
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataRoot;
afterAll(() => {
  if (previousDataDir === undefined) process.env.MUVKA_DATA_DIR = undefined;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: h.db, taskCenter: {} }),
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "p1" || projectId === "p2" ? { id: projectId, userId: "owner" } : null,
}));

import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { getActiveAgentSessionId } from "@/lib/server/agentConversations";
import { POST } from "./route";

const migrations = join(__dirname, ...Array(11).fill(".."), "packages", "db", "drizzle");

const SRC = "ses_src";
const T1 = `${SRC}:1001`;
const T2 = `${SRC}:1002`;

type SeedOptions = { turnState?: "completed" | "running"; compacted?: boolean };

function seed(options: SeedOptions = {}): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "owner", name: "O", passwordHash: "x", locale: "zh", createdAt: 1 })
    .run();
  for (const id of ["p1", "p2"]) {
    db.insert(projects).values({ id, userId: "owner", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  // compacted：两轮的首条都已被压缩进摘要，provider 里找不到下一轮首条，切点无从定位
  const provider = options.compacted
    ? [
        { role: "system", content: "SYS" },
        { role: "user", content: "[summary]", compressedSummary: true },
        { role: "assistant", content: "a2" },
      ]
    : [
        { role: "system", content: "SYS" },
        { role: "user", content: "q1", turnId: T1 },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2", turnId: T2 },
        { role: "assistant", content: "a2" },
      ];
  const transcript = {
    version: 1,
    messages: [
      { id: `${T1}-user`, role: "user", content: "q1" },
      { id: `${T1}-assistant`, role: "assistant", content: "a1" },
      { id: `${T2}-user`, role: "user", content: "q2" },
      { id: `${T2}-assistant`, role: "assistant", content: "a2" },
    ],
    pendingUserQuestion: null,
    turn: { id: T2, state: options.turnState ?? "completed", startedAt: 5 },
    revision: 4,
  };
  db.insert(agentSessions)
    .values({
      id: SRC,
      projectId: "p1",
      systemPrompt: "SYS",
      messages: provider,
      chunks: [],
      transcript,
      model: "",
      title: "Source",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function branch(body: unknown, projectId = "p1", sessionId = SRC) {
  return POST(
    new Request(
      `http://localhost/api/projects/${projectId}/agent/conversations/${sessionId}/branch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({ projectId, sessionId }) },
  );
}

beforeEach(() => {
  h.db = seed();
});

afterEach(() => {
  const leaked = agentTurnRegistry.attach("p1", SRC);
  if (leaked) agentTurnRegistry.finish("p1", SRC, leaked.controller);
  (h.db as MuvkaDb).$client.close();
});

describe("POST /agent/conversations/[sessionId]/branch", () => {
  it("成功 201 并设为活跃：新会话只含到所选轮结束为止的历史，源会话不变，标题用请求里的", async () => {
    const response = await branch({
      throughMessageId: `${T1}-assistant`,
      title: "Source · branch",
    });
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    expect(sessionId).not.toBe(SRC);
    const db = h.db as MuvkaDb;
    const copy = db.select().from(agentSessions).where(eq(agentSessions.id, sessionId)).get();
    expect(copy).toMatchObject({ projectId: "p1", title: "Source · branch" });
    const transcript = copy?.transcript as { messages: Array<{ id: string }> };
    expect(transcript.messages.map((m) => m.id)).toEqual([
      `${sessionId}:1001-user`,
      `${sessionId}:1001-assistant`,
    ]);
    expect(getActiveAgentSessionId("p1")).toBe(sessionId);
    const source = db.select().from(agentSessions).where(eq(agentSessions.id, SRC)).get();
    expect((source?.transcript as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("缺省标题沿用源标题；最后一轮整段复制", async () => {
    const response = await branch({ throughMessageId: `${T2}-assistant` });
    expect(response.status).toBe(201);
    const { sessionId } = (await response.json()) as { sessionId: string };
    const copy = (h.db as MuvkaDb)
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.id, sessionId))
      .get();
    expect(copy?.title).toBe("Source");
    expect((copy?.transcript as { messages: unknown[] }).messages).toHaveLength(4);
  });

  it("所选轮已被压缩：409 branch_point_unavailable，reason=compacted，不建会话", async () => {
    (h.db as MuvkaDb).$client.close();
    h.db = seed({ compacted: true });
    const response = await branch({ throughMessageId: `${T1}-assistant` });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "branch_point_unavailable",
      reason: "compacted",
    });
    expect((h.db as MuvkaDb).select().from(agentSessions).all()).toHaveLength(1);
  });

  it("最后一轮仍在运行：409 branch_point_unavailable，reason=active_turn", async () => {
    (h.db as MuvkaDb).$client.close();
    h.db = seed({ turnState: "running" });
    const response = await branch({ throughMessageId: `${T2}-assistant` });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "branch_point_unavailable",
      reason: "active_turn",
    });
  });

  it("消息不存在 404 message_not_found；标题超 80 字符 400；缺 throughMessageId 400", async () => {
    const missing = await branch({ throughMessageId: "nope" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: "message_not_found" });
    const longTitle = await branch({ throughMessageId: `${T1}-assistant`, title: "x".repeat(81) });
    expect(longTitle.status).toBe(400);
    expect(await longTitle.json()).toMatchObject({ error: "invalid_input" });
    expect((await branch({})).status).toBe(400);
  });

  it("跨项目会话 404 not_found，项目不可见 404", async () => {
    const foreign = await branch({ throughMessageId: `${T1}-assistant` }, "p2");
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: "not_found" });
    expect((await branch({ throughMessageId: `${T1}-assistant` }, "p9")).status).toBe(404);
    expect((h.db as MuvkaDb).select().from(agentSessions).all()).toHaveLength(1);
  });
});
