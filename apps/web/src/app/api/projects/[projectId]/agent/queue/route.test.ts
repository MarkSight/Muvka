/**
 * 排队输入的四个路由（D-1002）：入队准入、状态读取、取回 / 标引导、立即发送。
 *
 * 为什么用真实内存库：条目的取出（`DELETE … RETURNING`）与「已被取出就是 404」都要在库里观察；
 * 会话归属经 `getAgentSession`，在这里用只认 id 的桩。`startQueuedAgentTurn` 的真实执行由
 * `agentTurnRunner.test.ts` 覆盖，这里只验证路由对它的结果映射。
 */
import { join } from "node:path";
import {
  type MuvkaDb,
  agentQueuedInputs,
  agentSessions,
  createDb,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: null as unknown,
  started: null as null | { turnId: string; consumedIds: string[] },
  startCalls: 0,
}));

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: h.db, taskCenter: {} }),
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "p1" || projectId === "p2" ? { id: projectId, userId: "owner" } : null,
}));
vi.mock("@/lib/server/agent", () => {
  class AgentSessionNotFoundError extends Error {}
  return {
    AgentSessionNotFoundError,
    getAgentSession: (projectId: string, sessionId: string) => {
      const row = (h.db as MuvkaDb)
        .select()
        .from(agentSessions)
        .all()
        .find((r) => r.id === sessionId && r.projectId === projectId && r.deletedAt === 0);
      if (!row) throw new AgentSessionNotFoundError();
      return { session: { sessionId }, idle: { touch: () => {} } };
    },
  };
});
vi.mock("@/lib/server/llm", () => ({ defaultTextModelName: () => null }));
vi.mock("@/lib/server/agentTurnRunner", async () => {
  const { z } = await import("zod");
  return {
    // 与执行器导出的 schema 同形（真实定义由 agentTurnRunner.test.ts 覆盖）
    AgentTurnContextSchema: z.object({
      stage: z.string(),
      route: z.string().optional(),
      activeTab: z.string().optional(),
      scriptEpisodeId: z.string().optional(),
    }),
    startQueuedAgentTurn: () => {
      h.startCalls++;
      return h.started;
    },
  };
});

import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { enqueueAgentInput } from "@/lib/server/dataObjects/agentQueueCommands";
import { DELETE as itemDELETE, PATCH as itemPATCH } from "./[itemId]/route";
import { POST as dispatchPOST } from "./dispatch/route";
import { GET, POST } from "./route";

const migrations = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function seed(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "owner", name: "O", passwordHash: "x", locale: "zh", createdAt: 1 })
    .run();
  for (const id of ["p1", "p2"]) {
    db.insert(projects).values({ id, userId: "owner", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  for (const [id, projectId] of [
    ["s1", "p1"],
    ["s2", "p2"],
  ] as const) {
    db.insert(agentSessions)
      .values({
        id,
        projectId,
        systemPrompt: "",
        messages: [],
        chunks: [],
        model: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  return db;
}

const ctx = (projectId = "p1") => ({ params: Promise.resolve({ projectId }) });
const itemCtx = (itemId: string, projectId = "p1") => ({
  params: Promise.resolve({ projectId, itemId }),
});

function json(method: string, body: unknown, path = "agent/queue") {
  return new Request(`http://localhost/api/projects/p1/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function seedQueue(text = "排队一条", sessionId = "s1", projectId = "p1") {
  const result = enqueueAgentInput(h.db as MuvkaDb, {
    projectId,
    sessionId,
    actorId: "owner",
    text,
  });
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

beforeEach(() => {
  h.db = seed();
  h.started = null;
  h.startCalls = 0;
});

afterEach(() => {
  const leaked = agentTurnRegistry.attach("p1", "s1");
  if (leaked) agentTurnRegistry.finish("p1", "s1", leaked.controller);
  (h.db as MuvkaDb).$client.close();
});

describe("POST /agent/queue 入队准入", () => {
  it("会话空闲时 409 agent_turn_idle，客户端改为直接发送", async () => {
    const response = await POST(json("POST", { sessionId: "s1", text: "hi" }), ctx());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "agent_turn_idle" });
  });

  it("压缩阶段 409 agent_compressing", async () => {
    const lease = agentTurnRegistry.acquire("p1", "s1");
    if (!lease) throw new Error("lease");
    agentTurnRegistry.setPhase("p1", "s1", lease.controller, "compressing");
    const response = await POST(json("POST", { sessionId: "s1", text: "hi" }), ctx());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "agent_compressing" });
    lease.release();
  });

  it("含 @ 提及 400 queue_text_only；空白文本 400 empty_message；带附件字段 400 invalid_input", async () => {
    const lease = agentTurnRegistry.acquire("p1", "s1");
    const mention = await POST(json("POST", { sessionId: "s1", text: "看 @[asset:A1]" }), ctx());
    expect(mention.status).toBe(400);
    expect(await mention.json()).toMatchObject({ error: "queue_text_only" });
    const blank = await POST(json("POST", { sessionId: "s1", text: "   " }), ctx());
    expect(blank.status).toBe(400);
    expect(await blank.json()).toMatchObject({ error: "empty_message" });
    const attach = await POST(
      json("POST", { sessionId: "s1", text: "x", attachments: [{ url: "data:x" }] }),
      ctx(),
    );
    expect(attach.status).toBe(400);
    expect(await attach.json()).toMatchObject({ error: "invalid_input" });
    lease?.release();
  });

  it("成功 201，条目带入队时的模型与上下文，视图不含身份", async () => {
    const lease = agentTurnRegistry.acquire("p1", "s1");
    const response = await POST(
      json("POST", {
        sessionId: "s1",
        text: "  补充  ",
        model: "prov::text",
        effort: "high",
        context: { stage: "script" },
      }),
      ctx(),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { item: Record<string, unknown> };
    expect(body.item).toMatchObject({ text: "补充", steer: false });
    expect(Object.keys(body.item).sort()).toEqual(["createdAt", "id", "steer", "text"]);
    const row = (h.db as MuvkaDb).select().from(agentQueuedInputs).all()[0];
    expect(row).toMatchObject({ model: "prov::text", effort: "high", actorId: "owner" });
    expect(JSON.parse(row?.context ?? "null")).toEqual({ stage: "script" });
    lease?.release();
  });

  it("满 20 条 409 agent_queue_full；会话不属于本项目 404 not_found", async () => {
    const lease = agentTurnRegistry.acquire("p1", "s1");
    for (let i = 0; i < 20; i++) seedQueue(`m${i}`);
    const full = await POST(json("POST", { sessionId: "s1", text: "x" }), ctx());
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: "agent_queue_full" });
    const foreign = await POST(json("POST", { sessionId: "s2", text: "x" }), ctx());
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: "not_found" });
    lease?.release();
  });
});

describe("GET /agent/queue", () => {
  const get = (query: string, projectId = "p1") =>
    GET(
      new Request(`http://localhost/api/projects/${projectId}/agent/queue${query}`),
      ctx(projectId),
    );

  it("返回排队条目与轮次状态：空闲 / 运行 / 压缩", async () => {
    seedQueue("a");
    expect(await (await get("?sessionId=s1")).json()).toMatchObject({
      items: [{ text: "a" }],
      turn: { active: false, phase: null },
    });
    const lease = agentTurnRegistry.acquire("p1", "s1");
    if (!lease) throw new Error("lease");
    expect(((await (await get("?sessionId=s1")).json()) as { turn: unknown }).turn).toEqual({
      active: true,
      phase: "running",
    });
    agentTurnRegistry.setPhase("p1", "s1", lease.controller, "compressing");
    expect(((await (await get("?sessionId=s1")).json()) as { turn: unknown }).turn).toEqual({
      active: true,
      phase: "compressing",
    });
    lease.release();
  });

  it("缺 sessionId 400，别的项目的会话 404，项目不可见 404", async () => {
    expect((await get("")).status).toBe(400);
    expect((await get("?sessionId=s2")).status).toBe(404);
    expect((await get("?sessionId=s1", "p9")).status).toBe(404);
  });
});

describe("PATCH / DELETE /agent/queue/[itemId]", () => {
  it("PATCH 标引导；DELETE 取回原文；取回已消费条目 404 queue_item_gone", async () => {
    const item = seedQueue("原话");
    const patched = await itemPATCH(
      json("PATCH", { sessionId: "s1", steer: true }, `agent/queue/${item.id}`),
      itemCtx(item.id),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ item: { id: item.id, steer: true } });

    const del = () =>
      itemDELETE(
        new Request(`http://localhost/api/projects/p1/agent/queue/${item.id}?sessionId=s1`, {
          method: "DELETE",
        }),
        itemCtx(item.id),
      );
    const deleted = await del();
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ item: { text: "原话" } });

    const gone = await del();
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ error: "queue_item_gone" });
    const patchGone = await itemPATCH(
      json("PATCH", { sessionId: "s1", steer: true }, `agent/queue/${item.id}`),
      itemCtx(item.id),
    );
    expect(patchGone.status).toBe(404);
    expect(await patchGone.json()).toMatchObject({ error: "queue_item_gone" });
  });

  it("PATCH 只接 steer:true；DELETE 缺 sessionId 400；跨项目条目表现为 queue_item_gone", async () => {
    const item = seedQueue("p1 的话");
    const bad = await itemPATCH(
      json("PATCH", { sessionId: "s1", steer: false }, `agent/queue/${item.id}`),
      itemCtx(item.id),
    );
    expect(bad.status).toBe(400);
    const noSession = await itemDELETE(
      new Request(`http://localhost/api/projects/p1/agent/queue/${item.id}`, { method: "DELETE" }),
      itemCtx(item.id),
    );
    expect(noSession.status).toBe(400);
    const foreign = await itemDELETE(
      new Request(`http://localhost/api/projects/p2/agent/queue/${item.id}?sessionId=s2`, {
        method: "DELETE",
      }),
      itemCtx(item.id, "p2"),
    );
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: "queue_item_gone" });
  });
});

describe("POST /agent/queue/dispatch", () => {
  const dispatch = (sessionId = "s1") =>
    dispatchPOST(json("POST", { sessionId }, "agent/queue/dispatch"), ctx());

  it("队列为空 404 queue_empty；会话忙 409 agent_turn_busy；都不调用续跑", async () => {
    expect((await dispatch()).status).toBe(404);
    seedQueue("遗留");
    const lease = agentTurnRegistry.acquire("p1", "s1");
    const busy = await dispatch();
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: "agent_turn_busy" });
    expect(h.startCalls).toBe(0);
    lease?.release();
  });

  it("续跑成功 202 带 turnId；没有可用模型 409 model_not_configured", async () => {
    seedQueue("遗留");
    h.started = { turnId: "s1:1234", consumedIds: ["aqi_x"] };
    const accepted = await dispatch();
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ turnId: "s1:1234" });
    h.started = null;
    const noModel = await dispatch();
    expect(noModel.status).toBe(409);
    expect(await noModel.json()).toMatchObject({ error: "model_not_configured" });
  });

  it("会话不属于本项目 404 not_found", async () => {
    const response = await dispatch("s2");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
  });
});
