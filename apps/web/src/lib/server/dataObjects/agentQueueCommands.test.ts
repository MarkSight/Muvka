import { join } from "node:path";
import {
  agentQueuedInputs,
  agentSessions,
  createDb,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  AGENT_QUEUE_MAX_ITEMS,
  AGENT_QUEUE_MAX_TEXT,
  clearAgentQueue,
  consumeAllQueued,
  consumeSteeringInputs,
  countAgentQueue,
  enqueueAgentInput,
  listAgentQueue,
  markAgentQueueSteer,
  retrieveAgentQueueItem,
} from "./agentQueueCommands";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "usr_q", name: "Q", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  for (const id of ["p1", "p2"]) {
    db.insert(projects).values({ id, userId: "usr_q", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  for (const [id, projectId] of [
    ["s1", "p1"],
    ["s2", "p1"],
    ["s3", "p2"],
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

const base = { projectId: "p1", sessionId: "s1", actorId: "usr_q" };

function ok<T>(result: { ok: true; value: T } | { ok: false; code: string; message: string }): T {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.value;
}

describe("enqueueAgentInput", () => {
  it("按会话内 seq 递增入队，列表按发送顺序，视图不含身份与上下文", () => {
    const db = makeDb();
    const a = ok(enqueueAgentInput(db, { ...base, text: "第一条" }));
    const b = ok(enqueueAgentInput(db, { ...base, text: "第二条" }));
    ok(enqueueAgentInput(db, { ...base, sessionId: "s2", text: "别的会话" }));
    expect(a).toMatchObject({ text: "第一条", steer: false });
    expect(a.id).toMatch(/^aqi_/);
    expect(Object.keys(a).sort()).toEqual(["createdAt", "id", "steer", "text"]);
    expect(listAgentQueue(db, base).map((item) => item.text)).toEqual(["第一条", "第二条"]);
    expect(listAgentQueue(db, { ...base, sessionId: "s2" })).toHaveLength(1);
    const rows = db
      .select()
      .from(agentQueuedInputs)
      .where(eq(agentQueuedInputs.sessionId, "s1"))
      .all();
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
    expect(b.id).not.toBe(a.id);
  });

  it("取空后再入队 seq 重新从 1 起，仍按先后发送", () => {
    const db = makeDb();
    ok(enqueueAgentInput(db, { ...base, text: "旧" }));
    expect(consumeAllQueued(db, base)).toHaveLength(1);
    ok(enqueueAgentInput(db, { ...base, text: "新1" }));
    ok(enqueueAgentInput(db, { ...base, text: "新2" }));
    expect(listAgentQueue(db, base).map((item) => item.text)).toEqual(["新1", "新2"]);
  });

  it("文本 1～16000 字符，空白与超长拒绝；身份必填", () => {
    const db = makeDb();
    const blank = enqueueAgentInput(db, { ...base, text: "   \n" });
    expect(blank).toMatchObject({
      ok: false,
      code: "invalid_input",
      details: { reason: "empty_message" },
    });
    const long = enqueueAgentInput(db, { ...base, text: "x".repeat(AGENT_QUEUE_MAX_TEXT + 1) });
    expect(long).toMatchObject({
      ok: false,
      code: "invalid_input",
      details: { reason: "text_too_long" },
    });
    expect(enqueueAgentInput(db, { ...base, text: "x".repeat(AGENT_QUEUE_MAX_TEXT) }).ok).toBe(
      true,
    );
    expect(enqueueAgentInput(db, { ...base, actorId: " ", text: "hi" })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(countAgentQueue(db, base)).toBe(1);
  });

  it("满 20 条拒绝，取回一条后可再入队", () => {
    const db = makeDb();
    for (let i = 0; i < AGENT_QUEUE_MAX_ITEMS; i++) {
      ok(enqueueAgentInput(db, { ...base, text: `m${i}` }));
    }
    expect(enqueueAgentInput(db, { ...base, text: "溢出" })).toMatchObject({
      ok: false,
      code: "operation_failed",
      details: { reason: "agent_queue_full", limit: AGENT_QUEUE_MAX_ITEMS },
    });
    const first = listAgentQueue(db, base)[0];
    ok(retrieveAgentQueueItem(db, { ...base, itemId: first?.id ?? "" }));
    expect(enqueueAgentInput(db, { ...base, text: "可以了" }).ok).toBe(true);
    expect(countAgentQueue(db, base)).toBe(AGENT_QUEUE_MAX_ITEMS);
  });

  it("会话不属于项目或已软删时 not_found，不写行", () => {
    const db = makeDb();
    expect(enqueueAgentInput(db, { ...base, sessionId: "s3", text: "跨项目" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
    db.update(agentSessions).set({ deletedAt: 5 }).where(eq(agentSessions.id, "s2")).run();
    expect(enqueueAgentInput(db, { ...base, sessionId: "s2", text: "已删" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(0);
  });
});

describe("markAgentQueueSteer", () => {
  it("把排队条目单向标为引导；已被取出或跨会话 / 跨项目返回 queue_item_gone", () => {
    const db = makeDb();
    const item = ok(enqueueAgentInput(db, { ...base, text: "改成竖屏" }));
    const other = ok(
      enqueueAgentInput(db, { projectId: "p2", sessionId: "s3", actorId: "usr_q", text: "别人的" }),
    );
    expect(ok(markAgentQueueSteer(db, { ...base, itemId: item.id }))).toMatchObject({
      id: item.id,
      steer: true,
    });
    expect(ok(markAgentQueueSteer(db, { ...base, itemId: item.id })).steer).toBe(true);
    for (const target of [
      { ...base, itemId: other.id },
      { ...base, sessionId: "s2", itemId: item.id },
      { ...base, itemId: "aqi_none" },
    ]) {
      expect(markAgentQueueSteer(db, target)).toMatchObject({
        ok: false,
        code: "not_found",
        details: { reason: "queue_item_gone" },
      });
    }
    expect(listAgentQueue(db, { projectId: "p2", sessionId: "s3" })[0]?.steer).toBe(false);
  });
});

describe("取出语义", () => {
  it("consumeSteeringInputs 只取 steer=1 的条目并删除，按 seq 返回 id 与文本", () => {
    const db = makeDb();
    const a = ok(enqueueAgentInput(db, { ...base, text: "a" }));
    ok(enqueueAgentInput(db, { ...base, text: "b" }));
    const c = ok(enqueueAgentInput(db, { ...base, text: "c" }));
    ok(markAgentQueueSteer(db, { ...base, itemId: c.id }));
    ok(markAgentQueueSteer(db, { ...base, itemId: a.id }));
    expect(consumeSteeringInputs(db, base)).toEqual([
      { id: a.id, text: "a" },
      { id: c.id, text: "c" },
    ]);
    expect(listAgentQueue(db, base).map((item) => item.text)).toEqual(["b"]);
    expect(consumeSteeringInputs(db, base)).toEqual([]);
  });

  it("consumeAllQueued 按序取出全部并带模型 / 强度 / 上下文 / 身份，取完队列为空", () => {
    const db = makeDb();
    ok(
      enqueueAgentInput(db, {
        ...base,
        text: "带上下文",
        model: "prov::m1",
        effort: "high",
        context: { stage: "script", route: "/p/1" },
      }),
    );
    ok(enqueueAgentInput(db, { ...base, text: "默认" }));
    const rows = consumeAllQueued(db, base);
    expect(rows.map((row) => row.text)).toEqual(["带上下文", "默认"]);
    expect(rows[0]).toMatchObject({
      actorId: "usr_q",
      model: "prov::m1",
      effort: "high",
      context: { stage: "script", route: "/p/1" },
      steer: false,
    });
    expect(rows[1]).toMatchObject({ model: null, effort: null, context: null });
    expect(countAgentQueue(db, base)).toBe(0);
    expect(consumeAllQueued(db, base)).toEqual([]);
  });

  it("取回 / 删除返回原文且条目消失；再取一次、跨会话、跨项目都是 queue_item_gone", () => {
    const db = makeDb();
    const item = ok(enqueueAgentInput(db, { ...base, text: "原文  保留" }));
    expect(retrieveAgentQueueItem(db, { ...base, sessionId: "s2", itemId: item.id }).ok).toBe(
      false,
    );
    expect(
      retrieveAgentQueueItem(db, { projectId: "p2", sessionId: "s1", itemId: item.id }).ok,
    ).toBe(false);
    expect(ok(retrieveAgentQueueItem(db, { ...base, itemId: item.id }))).toMatchObject({
      id: item.id,
      text: "原文  保留",
    });
    expect(retrieveAgentQueueItem(db, { ...base, itemId: item.id })).toMatchObject({
      ok: false,
      code: "not_found",
      details: { reason: "queue_item_gone" },
    });
    expect(countAgentQueue(db, base)).toBe(0);
  });

  it("clearAgentQueue 只清本会话并返回条数", () => {
    const db = makeDb();
    ok(enqueueAgentInput(db, { ...base, text: "1" }));
    ok(enqueueAgentInput(db, { ...base, text: "2" }));
    ok(enqueueAgentInput(db, { ...base, sessionId: "s2", text: "3" }));
    expect(clearAgentQueue(db, base)).toBe(2);
    expect(clearAgentQueue(db, { projectId: "p2", sessionId: "s2" })).toBe(0);
    expect(countAgentQueue(db, { ...base, sessionId: "s2" })).toBe(1);
  });
});
