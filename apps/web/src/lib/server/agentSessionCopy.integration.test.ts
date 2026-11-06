import { createHash } from "node:crypto";
/**
 * 会话复制契约（D-1009）与编辑截断（D-1008 库部分）的集成测试：真实内存库 + 隔离 Data Root。
 *
 * 临时 Data Root 只建在 `CALLIOPE_TEMP_ROOT` 或 R: 下，不碰系统临时目录。Data Root 必须在归档 owner
 * 首次加载前设置，所以放进 `vi.hoisted`。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type MuvkaDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  approvalEvents,
  createDb,
  creativeMemory,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Data Root 必须在归档 owner 首次加载前设置：放进 vi.hoisted，且只建在 CALLIOPE_TEMP_ROOT 或 R: 下。
const isolated = await vi.hoisted(async () => {
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const previousDataDir = process.env.MUVKA_DATA_DIR;
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/agent-session-copy";
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "root-"));
  process.env.MUVKA_DATA_DIR = root;
  return { previousDataDir, root };
});

const { agentTurnRegistry } = await import("./agentConversationRuntime");
const {
  AgentSessionCopyError,
  branchAgentSession,
  getActiveAgentSessionId,
  prepareAgentSessionCopy,
  truncateAgentConversation,
} = await import("./agentConversations");
const { readAgentArchiveChunk } = await import("./agentArchive");
const { resolveEditAnchor } = await import("./agentHistoryAnchors");

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const serverGlobal = globalThis as unknown as {
  __muvka?: { db: MuvkaDb; taskCenter: TaskCenter };
};
const previousServerContext = serverGlobal.__muvka;

const SRC = "ses_src";
const T1 = `${SRC}:1001`;
const T2 = `${SRC}:1002`;
const T3 = `${SRC}:1003`;
const VALID_CHUNK = "### user\nhello @[asset:A1]\n\n### assistant\nok";

function newDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  return db;
}

function makeMainDb(): MuvkaDb {
  const db = newDb();
  serverGlobal.__muvka = { db, taskCenter: new TaskCenter(db, { pollMs: 100_000 }) };
  return db;
}

function seedProjects(db: MuvkaDb, projectIds: string[]): void {
  db.insert(users)
    .values({ id: "usr_copy", name: "Copy", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .onConflictDoNothing()
    .run();
  for (const id of projectIds) {
    db.insert(projects)
      .values({ id, userId: "usr_copy", name: id, createdAt: 1, updatedAt: 1 })
      .run();
  }
}

function writeChunkFile(projectId: string, filename: string, content: string): string {
  const ref = `projects/${projectId}/chunks/${filename}`;
  const full = join(isolated.root, ...ref.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return ref;
}

function chunkFiles(projectId: string): string[] {
  const dir = join(isolated.root, "projects", projectId, "chunks");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

interface SeedOptions {
  projectId?: string;
  sessionId?: string;
  chunks?: string[];
  waitingApproval?: boolean;
  confirmedMemoryId?: string;
}

/** 三轮会话：t1 带一次工具调用，t2、t3 各一问一答；t1 / t3 各有一个钉，t2 / t3 各有一个候选。 */
function seedSource(db: MuvkaDb, options: SeedOptions = {}) {
  const projectId = options.projectId ?? "p1";
  const sessionId = options.sessionId ?? SRC;
  const turn = (n: number) => `${sessionId}:${1000 + n}`;
  const chunks = (options.chunks ?? []).map((path, index) => ({
    path,
    topics: `topic-${index}`,
    createdAt: 10 + index,
  }));
  const summary = chunks.length
    ? [
        {
          role: "user",
          content: `[summary] archived: ${chunks.map((c) => c.path).join(" , ")}`,
          compressedSummary: true,
          chunkPath: chunks.at(-1)?.path,
          topics: "t",
        },
      ]
    : [];
  const waiting = options.waitingApproval === true;
  const provider = [
    { role: "system", content: "SYS" },
    ...summary,
    { role: "user", content: "q1 @[asset:A1]", turnId: turn(1) },
    { role: "user", content: "[SYSTEM] route", systemInjected: true },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call1", name: "write_project_state", arguments: { note: "@[asset:A1]" } }],
    },
    {
      role: "tool",
      content: '{"ok":"@[asset:A1]"}',
      toolCallId: "call1",
      toolName: "write_project_state",
    },
    { role: "assistant", content: "a1 @[asset:A1]" },
    { role: "user", content: "q2", turnId: turn(2) },
    { role: "assistant", content: "a2" },
    { role: "user", content: "q3", turnId: turn(3) },
    waiting
      ? {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call2", name: "delete_asset", arguments: { id: "A1" } }],
        }
      : { role: "assistant", content: "a3" },
    ...(waiting
      ? [
          {
            role: "tool",
            content: JSON.stringify({
              approval: { status: "requested", requestId: "req1" },
              approvalContinuation: { skillNames: [] },
            }),
            toolCallId: "call2",
            toolName: "delete_asset",
          },
        ]
      : []),
  ];
  const approvalPart = {
    type: "approval",
    approval: {
      type: "approval",
      requestId: "req1",
      status: "requested",
      toolCallId: "call2",
      toolName: "delete_asset",
      projectId,
      sessionId,
      turnId: turn(3),
    },
  };
  const transcript = {
    version: 1,
    messages: [
      { id: `${turn(1)}-user`, role: "user", content: "q1 @[asset:A1]" },
      {
        id: `${turn(1)}-assistant`,
        role: "assistant",
        content: "a1 @[asset:A1]",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call1",
              toolName: "write_project_state",
              args: { note: "@[asset:A1]" },
              state: "result",
              result: { ok: "@[asset:A1]" },
            },
          },
          { type: "text", text: "a1 @[asset:A1]" },
        ],
      },
      { id: `${turn(2)}-user`, role: "user", content: "q2" },
      { id: `${turn(2)}-assistant`, role: "assistant", content: "a2" },
      {
        id: `${turn(3)}-user`,
        role: "user",
        content: "q3",
        experimental_attachments: [{ name: "x", url: `projects/${projectId}/uploads/old.png` }],
      },
      waiting
        ? {
            id: `${turn(3)}-assistant`,
            role: "assistant",
            content: "",
            parts: [approvalPart],
          }
        : { id: `${turn(3)}-assistant`, role: "assistant", content: "a3" },
    ],
    pendingUserQuestion: null,
    turn: {
      id: turn(3),
      state: waiting ? "waiting_input" : "completed",
      startedAt: 5,
    },
    revision: 9,
  };
  db.insert(agentSessions)
    .values({
      id: sessionId,
      projectId,
      systemPrompt: "SYS",
      messages: provider,
      transcript,
      chunks,
      model: "m",
      title: "Source",
      deletedAt: 0,
      lastMessageAt: 50,
      createdAt: 1,
      updatedAt: 50,
    })
    .run();
  const pin = (id: string, messageId: string, snapshot: string) => ({
    id,
    projectId,
    sessionId,
    episodeId: "",
    messageId,
    enabled: true,
    order: 0,
    snapshot,
    contentHash: createHash("sha256").update(snapshot, "utf8").digest("hex"),
    createdAt: 5,
    updatedAt: 5,
  });
  db.insert(agentContextPins)
    .values([
      pin(`pin_${sessionId}_a`, `${turn(1)}-user`, "q1 @[asset:A1]"),
      pin(`pin_${sessionId}_b`, `${turn(3)}-user`, "q3"),
    ])
    .run();
  const candidate = (id: string, turnId: string, extra: Record<string, unknown> = {}) => ({
    id,
    projectId,
    sessionId,
    turnId,
    fingerprint: `fp-${id}`,
    decisionKey: `key-${id}`,
    title: "T @[asset:A1]",
    content: "C @[asset:A1]",
    status: "provisional",
    createdAt: 6,
    updatedAt: 6,
    ...extra,
  });
  const rows = [
    candidate(`cand_${sessionId}_a`, turn(2), {
      ...(options.confirmedMemoryId
        ? { status: "confirmed", confirmedMemoryId: options.confirmedMemoryId, confirmedAt: 7 }
        : {}),
    }),
    candidate(`cand_${sessionId}_b`, turn(3)),
  ];
  db.insert(agentDecisionCandidates).values(rows).run();
  return { projectId, sessionId };
}

function seedMemory(db: MuvkaDb, projectId: string, id: string) {
  db.insert(creativeMemory)
    .values({
      id,
      projectId,
      kind: "decision",
      title: "m",
      content: "m",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function sessionRow(db: MuvkaDb, id: string) {
  return db.select().from(agentSessions).where(eq(agentSessions.id, id)).get();
}

afterEach(() => {
  serverGlobal.__muvka?.db.$client.close();
  serverGlobal.__muvka = undefined;
});

afterAll(() => {
  serverGlobal.__muvka = previousServerContext;
  if (isolated.previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = isolated.previousDataDir;
  rmSync(isolated.root, { recursive: true, force: true });
});

describe("D-1009 同项目分支", () => {
  it("分支到第 2 轮：两域边界、id 前缀换新、钉与候选重映射、归档共享引用", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    const ref = writeChunkFile("p1", "shared.md", VALID_CHUNK);
    seedSource(db, { chunks: [ref] });
    const before = chunkFiles("p1");

    const result = await branchAgentSession(db, {
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p1", title: "Branch", makeActive: true },
      throughTurnId: T2,
    });

    const copy = sessionRow(db, result.sessionId);
    const n = result.sessionId;
    expect(copy).toMatchObject({ projectId: "p1", title: "Branch", systemPrompt: "SYS" });
    const messages = copy?.messages as Array<Record<string, unknown>>;
    // system + 摘要 + t1 轮（5 条）+ t2 轮（2 条）；t3 首条起整体被切掉。
    expect(messages).toHaveLength(9);
    expect(messages.at(-1)).toMatchObject({ role: "assistant", content: "a2" });
    const heads = messages.filter((m) => m.turnId).map((m) => m.turnId);
    expect(heads).toEqual([`${n}:1001`, `${n}:1002`]);
    const transcript = copy?.transcript as {
      messages: Array<{ id: string }>;
      revision: number;
      turn: unknown;
      pendingUserQuestion: unknown;
    };
    expect(transcript.messages.map((m) => m.id)).toEqual([
      `${n}:1001-user`,
      `${n}:1001-assistant`,
      `${n}:1002-user`,
      `${n}:1002-assistant`,
    ]);
    expect(transcript.revision).toBe(1);
    expect(transcript.turn).toBeNull();
    expect(transcript.pendingUserQuestion).toBeNull();
    expect([...result.turnIdMap]).toEqual([
      [T1, `${n}:1001`],
      [T2, `${n}:1002`],
    ]);
    expect(result.messageIdMap.get(`${T2}-assistant`)).toBe(`${n}:1002-assistant`);
    expect(result.messageIdMap.size).toBe(4);

    const pins = db.select().from(agentContextPins).where(eq(agentContextPins.sessionId, n)).all();
    expect(pins.map((p) => p.messageId)).toEqual([`${n}:1001-user`]);
    expect(pins[0]?.id).not.toBe(`pin_${SRC}_a`);
    const candidates = db
      .select()
      .from(agentDecisionCandidates)
      .where(eq(agentDecisionCandidates.sessionId, n))
      .all();
    expect(candidates.map((c) => c.turnId)).toEqual([`${n}:1002`]);
    expect(result.copied).toMatchObject({
      providerMessages: 9,
      transcriptMessages: 4,
      pins: 1,
      decisionCandidates: 1,
    });

    expect(copy?.chunks).toEqual(sessionRow(db, SRC)?.chunks);
    expect(result.chunkRefMap.get(ref)).toBe(ref);
    expect(chunkFiles("p1")).toEqual(before);
    expect(getActiveAgentSessionId("p1")).toBe(n);
    expect((sessionRow(db, SRC)?.messages as unknown[]).length).toBe(11);
  });

  it("切点不可用与源不存在", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    seedSource(db);
    const source = { db, projectId: "p1", sessionId: SRC };
    const target = { projectId: "p1" };
    await expect(
      prepareAgentSessionCopy({
        source: { ...source, sessionId: "ses_missing" },
        target,
        throughTurnId: null,
      }),
    ).rejects.toMatchObject({ code: "source_not_found" });
    await expect(
      prepareAgentSessionCopy({ source, target, throughTurnId: "nope" }),
    ).rejects.toMatchObject({ code: "turn_not_found" });
    // 摘要把 t3 首条压掉后，t2 之后没有可对齐的切点。
    db.update(agentSessions)
      .set({
        messages: [
          { role: "system", content: "SYS" },
          { role: "user", content: "sum", compressedSummary: true },
          { role: "assistant", content: "tail" },
        ],
      })
      .where(eq(agentSessions.id, SRC))
      .run();
    await expect(
      prepareAgentSessionCopy({ source, target, throughTurnId: T2 }),
    ).rejects.toMatchObject({ code: "branch_point_unavailable", reason: "compacted" });
    expect(AgentSessionCopyError).toBeTypeOf("function");
  });
});

describe("D-1009 跨库复制", () => {
  it("源为另一个库句柄：会话、钉、候选写入主库，切片库不被写", async () => {
    const main = makeMainDb();
    seedProjects(main, ["p1"]);
    const slice = newDb();
    seedProjects(slice, ["p_old"]);
    seedSource(slice, { projectId: "p_old" });
    const prepared = await prepareAgentSessionCopy({
      source: { db: slice, projectId: "p_old", sessionId: SRC },
      target: { projectId: "p1", sessionId: "ses_new", makeActive: true },
      throughTurnId: null,
    });
    expect(prepared.sessionId).toBe("ses_new");
    const result = main.transaction((tx) => prepared.commit(tx));
    expect(result.sessionId).toBe("ses_new");
    expect(sessionRow(main, "ses_new")?.projectId).toBe("p1");
    expect(main.select().from(agentContextPins).all()).toHaveLength(2);
    expect(main.select().from(agentDecisionCandidates).all()).toHaveLength(2);
    for (const row of main.select().from(agentContextPins).all()) {
      expect(row).toMatchObject({ projectId: "p1", sessionId: "ses_new" });
    }
    expect(slice.select().from(agentSessions).all()).toHaveLength(1);
    expect(slice.select().from(agentContextPins).all()).toHaveLength(2);
    expect(result.turnIdMap.get(T3)).toBe("ses_new:1003");
    slice.$client.close();
  });

  it("注入 readChunk：块写到目标 chunks 目录；null 与格式不合规记 null 且引用被替换；目标不可写时拒绝", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p2", "p3"]);
    const good = "projects/p1/chunks/good.md";
    const missing = "projects/p1/chunks/missing.md";
    const bad = "projects/p1/chunks/bad.md";
    seedSource(db, { chunks: [good, missing, bad] });
    const served: Record<string, Buffer | null> = {
      [good]: Buffer.from(VALID_CHUNK, "utf8"),
      [missing]: null,
      [bad]: Buffer.from("not an archive", "utf8"),
    };
    const prepared = await prepareAgentSessionCopy({
      source: {
        db,
        projectId: "p1",
        sessionId: SRC,
        readChunk: async (ref) => served[ref] ?? null,
      },
      target: { projectId: "p2" },
      throughTurnId: null,
    });
    const result = db.transaction((tx) => prepared.commit(tx));
    const newRef = result.chunkRefMap.get(good);
    expect(newRef).toMatch(/^projects\/p2\/chunks\/chunk-.+\.md$/);
    expect(result.chunkRefMap.get(missing)).toBeNull();
    expect(result.chunkRefMap.get(bad)).toBeNull();
    expect(chunkFiles("p2")).toHaveLength(1);
    const copy = sessionRow(db, result.sessionId);
    expect(copy?.chunks).toEqual([{ path: newRef, topics: "topic-0", createdAt: 10 }]);
    const read = readAgentArchiveChunk(db, {
      projectId: "p2",
      sessionId: result.sessionId,
      chunkIndex: 0,
    });
    expect(read).toMatchObject({ availability: "available" });
    const summary = (copy?.messages as Array<Record<string, unknown>>).find(
      (m) => m.compressedSummary,
    );
    expect(summary?.content).toContain(newRef);
    expect(summary?.content).toContain("[archived chunk unavailable]");
    expect(String(summary?.content)).not.toContain(missing);
    // 摘要的 chunkPath 指向被丢弃的块时去掉该字段。
    expect(summary).not.toHaveProperty("chunkPath");
    expect(result.copied.chunks).toBe(1);

    // 目标 chunks 路径被占成普通文件：写入失败，归档文件不残留。
    mkdirSync(join(isolated.root, "projects", "p3"), { recursive: true });
    writeFileSync(join(isolated.root, "projects", "p3", "chunks"), "block", "utf8");
    await expect(
      prepareAgentSessionCopy({
        source: {
          db,
          projectId: "p1",
          sessionId: SRC,
          readChunk: async (ref) => served[ref] ?? null,
        },
        target: { projectId: "p3" },
        throughTurnId: null,
      }),
    ).rejects.toMatchObject({ code: "archive_copy_failed" });
  });

  it("目标 chunks 目录是指向 Data Root 之外的链接时拒绝", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p4"]);
    const good = "projects/p1/chunks/good.md";
    seedSource(db, { chunks: [good] });
    const outside = mkdtempSync(join(dirname(isolated.root), "outside-"));
    mkdirSync(join(isolated.root, "projects", "p4"), { recursive: true });
    try {
      symlinkSync(outside, join(isolated.root, "projects", "p4", "chunks"), "junction");
    } catch {
      return;
    }
    await expect(
      prepareAgentSessionCopy({
        source: {
          db,
          projectId: "p1",
          sessionId: SRC,
          readChunk: async () => Buffer.from(VALID_CHUNK, "utf8"),
        },
        target: { projectId: "p4" },
        throughTurnId: null,
      }),
    ).rejects.toMatchObject({ code: "archive_copy_failed" });
    expect(readdirSync(outside)).toEqual([]);
    rmSync(outside, { recursive: true, force: true });
  });

  it("缺省读取器读源项目归档并复制到目标项目", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p5"]);
    const ref = writeChunkFile("p1", "default.md", VALID_CHUNK);
    seedSource(db, { chunks: [ref] });
    const prepared = await prepareAgentSessionCopy({
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p5" },
      throughTurnId: null,
    });
    const result = db.transaction((tx) => prepared.commit(tx));
    expect(result.chunkRefMap.get(ref)).toMatch(/^projects\/p5\/chunks\//);
    expect(chunkFiles("p5")).toHaveLength(1);
  });
});

describe("D-1009 内容重写", () => {
  it("rewrite.text 改写两域内容、钉快照与候选正文；结构 id 不经钩子；钉 contentHash 重算", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p2"]);
    seedSource(db);
    const calls: string[] = [];
    const text = (value: string) => {
      calls.push(value);
      return value.replaceAll("@[asset:A1]", "@[asset:B1]").replaceAll("old.png", "new.png");
    };
    const prepared = await prepareAgentSessionCopy({
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p2" },
      throughTurnId: null,
      rewrite: { text },
    });
    const result = db.transaction((tx) => prepared.commit(tx));
    const copy = sessionRow(db, result.sessionId);
    const provider = copy?.messages as Array<Record<string, unknown>>;
    expect(provider[1]?.content).toBe("q1 @[asset:B1]");
    const call = (provider[3]?.toolCalls as Array<{ arguments: unknown; id: string }>)[0];
    expect(call?.arguments).toEqual({ note: "@[asset:B1]" });
    expect(call?.id).toBe("call1");
    expect(provider[4]?.content).toBe('{"ok":"@[asset:B1]"}');
    const transcript = copy?.transcript as {
      messages: Array<Record<string, unknown>>;
    };
    expect(transcript.messages[0]?.content).toBe("q1 @[asset:B1]");
    const parts = transcript.messages[1]?.parts as Array<Record<string, unknown>>;
    expect(parts[1]).toMatchObject({ type: "text", text: "a1 @[asset:B1]" });
    expect(parts[0]).toMatchObject({
      toolInvocation: { args: { note: "@[asset:B1]" }, result: { ok: "@[asset:B1]" } },
    });
    const attachments = transcript.messages[4]?.experimental_attachments as Array<{ url: string }>;
    expect(attachments[0]?.url).toBe("projects/p1/uploads/new.png");

    const pin = db
      .select()
      .from(agentContextPins)
      .where(
        and(
          eq(agentContextPins.sessionId, result.sessionId),
          eq(agentContextPins.messageId, `${result.sessionId}:1001-user`),
        ),
      )
      .get();
    expect(pin?.snapshot).toBe("q1 @[asset:B1]");
    expect(pin?.contentHash).toBe(
      createHash("sha256").update("q1 @[asset:B1]", "utf8").digest("hex"),
    );
    const candidate = db
      .select()
      .from(agentDecisionCandidates)
      .where(eq(agentDecisionCandidates.sessionId, result.sessionId))
      .all();
    expect(candidate[0]).toMatchObject({ title: "T @[asset:B1]", content: "C @[asset:B1]" });

    const structural = [
      SRC,
      result.sessionId,
      T1,
      T2,
      T3,
      "user",
      "assistant",
      "tool",
      "system",
      "call1",
    ];
    for (const value of calls) {
      expect(structural.some((id) => value === id || value.includes(`${SRC}:`))).toBe(false);
    }
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("D-1009 事务边界", () => {
  it("回滚后无行且 discard 删除准备阶段的块文件；commit 不自开事务；提交后 discard 为空操作", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p6"]);
    const ref = writeChunkFile("p1", "tx.md", VALID_CHUNK);
    seedSource(db, { chunks: [ref] });
    const request = {
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p6", sessionId: "ses_tx" },
      throughTurnId: null,
    };

    const rolledBack = await prepareAgentSessionCopy(request);
    expect(chunkFiles("p6")).toHaveLength(1);
    expect(() =>
      db.transaction((tx) => {
        rolledBack.commit(tx);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(sessionRow(db, "ses_tx")).toBeUndefined();
    expect(
      db.select().from(agentContextPins).where(eq(agentContextPins.sessionId, "ses_tx")).all(),
    ).toEqual([]);
    expect(
      db
        .select()
        .from(agentDecisionCandidates)
        .where(eq(agentDecisionCandidates.sessionId, "ses_tx"))
        .all(),
    ).toEqual([]);
    rolledBack.discard();
    expect(chunkFiles("p6")).toEqual([]);

    const committed = await prepareAgentSessionCopy(request);
    let nested = 0;
    db.transaction((tx) => {
      const probe = new Proxy(tx, {
        get(target, key, receiver) {
          if (key === "transaction") nested++;
          return Reflect.get(target, key, receiver);
        },
      });
      committed.commit(probe);
    });
    expect(nested).toBe(0);
    expect(sessionRow(db, "ses_tx")).toBeDefined();
    committed.discard();
    expect(chunkFiles("p6")).toHaveLength(1);
    expect(() => db.transaction((tx) => committed.commit(tx))).toThrow();
  });
});

describe("D-1009 未结束的轮次与审批", () => {
  it("源最后一轮 waiting_input：副本为 interrupted，审批作废，approval_events 不复制", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    seedSource(db, { waitingApproval: true });
    db.insert(approvalEvents)
      .values({
        id: "ape_1",
        requestId: "req1",
        projectId: "p1",
        sessionId: SRC,
        turnId: T3,
        toolCallId: "call2",
        toolName: "delete_asset",
        toolArgsHash: "h",
        status: "requested",
        expiresAt: 99,
        policyVersion: "v",
        signature: "s",
        actor: "system",
        createdAt: 1,
      })
      .run();
    const result = await branchAgentSession(db, {
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p1" },
      throughTurnId: null,
    });
    const n = result.sessionId;
    expect(result.interruptedTurnId).toBe(`${n}:1003`);
    const copy = sessionRow(db, n);
    const transcript = copy?.transcript as {
      turn: Record<string, unknown>;
      pendingUserQuestion: unknown;
      messages: Array<{ parts?: Array<Record<string, any>> }>;
    };
    expect(transcript.turn).toMatchObject({
      id: `${n}:1003`,
      state: "interrupted",
      errorCode: "interrupted",
    });
    expect(typeof transcript.turn.finishedAt).toBe("number");
    const approval = transcript.messages.at(-1)?.parts?.[0]?.approval;
    expect(approval).toMatchObject({ status: "invalidated", sessionId: n, turnId: `${n}:1003` });
    const tool = (copy?.messages as Array<Record<string, unknown>>).find(
      (m) => m.role === "tool" && m.toolCallId === "call2",
    );
    expect(JSON.parse(String(tool?.content))).toEqual({
      status: "invalidated",
      reason: "approval_not_copied",
    });
    expect(
      db.select().from(approvalEvents).where(eq(approvalEvents.sessionId, n)).all(),
    ).toHaveLength(0);
    expect(db.select().from(approvalEvents).all()).toHaveLength(1);
  });

  it("主库注册表里仍有活动轮次时整会话复制拒绝 active_turn", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    seedSource(db);
    const lease = agentTurnRegistry.acquire("p1", SRC);
    expect(lease).not.toBeNull();
    try {
      await expect(
        prepareAgentSessionCopy({
          source: { db, projectId: "p1", sessionId: SRC },
          target: { projectId: "p1" },
          throughTurnId: null,
        }),
      ).rejects.toMatchObject({ code: "active_turn" });
    } finally {
      lease?.release();
    }
  });
});

describe("D-1009 候选的记忆映射", () => {
  it("跨项目未提供 confirmedMemoryId 映射 rewrite_required；返回 null 的候选不复制；映射到目标行则写入", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1", "p2"]);
    seedMemory(db, "p1", "mem_p1");
    seedMemory(db, "p2", "mem_p2");
    seedSource(db, { confirmedMemoryId: "mem_p1" });
    const base = {
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p2" },
      throughTurnId: null,
    };
    await expect(prepareAgentSessionCopy(base)).rejects.toMatchObject({
      code: "rewrite_required",
    });

    const dropped = await prepareAgentSessionCopy({
      ...base,
      rewrite: { confirmedMemoryId: () => null },
    });
    const droppedResult = db.transaction((tx) => dropped.commit(tx));
    const droppedRows = db
      .select()
      .from(agentDecisionCandidates)
      .where(eq(agentDecisionCandidates.sessionId, droppedResult.sessionId))
      .all();
    expect(droppedRows.map((r) => r.turnId)).toEqual([`${droppedResult.sessionId}:1003`]);

    const mapped = await prepareAgentSessionCopy({
      ...base,
      rewrite: { confirmedMemoryId: (id) => (id === "mem_p1" ? "mem_p2" : null) },
    });
    const mappedResult = db.transaction((tx) => mapped.commit(tx));
    const mappedRows = db
      .select()
      .from(agentDecisionCandidates)
      .where(eq(agentDecisionCandidates.sessionId, mappedResult.sessionId))
      .all();
    expect(mappedRows.find((r) => r.confirmedMemoryId)).toMatchObject({
      confirmedMemoryId: "mem_p2",
      status: "confirmed",
      projectId: "p2",
    });
  });
});

describe("D-1009 复制后互不影响", () => {
  it("改源会话（新增消息、删钉、确认候选）不影响副本，反之亦然", async () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    seedSource(db);
    const result = await branchAgentSession(db, {
      source: { db, projectId: "p1", sessionId: SRC },
      target: { projectId: "p1" },
      throughTurnId: null,
    });
    const n = result.sessionId;
    const snapshotOf = (id: string) => ({
      messages: JSON.stringify(sessionRow(db, id)?.messages),
      pins: db
        .select()
        .from(agentContextPins)
        .where(eq(agentContextPins.sessionId, id))
        .all()
        .map((p) => p.messageId),
      candidates: db
        .select()
        .from(agentDecisionCandidates)
        .where(eq(agentDecisionCandidates.sessionId, id))
        .all()
        .map((c) => c.status),
    });
    const copyBefore = snapshotOf(n);
    const sourceBefore = snapshotOf(SRC);

    db.update(agentSessions)
      .set({ messages: [{ role: "system", content: "changed" }] })
      .where(eq(agentSessions.id, SRC))
      .run();
    db.delete(agentContextPins)
      .where(eq(agentContextPins.id, `pin_${SRC}_a`))
      .run();
    db.update(agentDecisionCandidates)
      .set({ status: "rejected" })
      .where(eq(agentDecisionCandidates.sessionId, SRC))
      .run();
    expect(snapshotOf(n)).toEqual(copyBefore);

    db.update(agentSessions)
      .set({ messages: [{ role: "system", content: "copy changed" }] })
      .where(eq(agentSessions.id, n))
      .run();
    db.delete(agentContextPins).where(eq(agentContextPins.sessionId, n)).run();
    expect(snapshotOf(SRC).messages).toBe(JSON.stringify([{ role: "system", content: "changed" }]));
    expect(sourceBefore.candidates).toHaveLength(2);
    expect(snapshotOf(SRC).pins).toEqual([`${T3}-user`]);
  });
});

describe("D-1008 truncateAgentConversation", () => {
  it("同一事务内写回两域截断结果，删被截消息上的钉与暂定候选，保留已确认候选", () => {
    const db = makeMainDb();
    seedProjects(db, ["p1"]);
    seedSource(db);
    db.update(agentDecisionCandidates)
      .set({ status: "confirmed" })
      .where(eq(agentDecisionCandidates.id, `cand_${SRC}_b`))
      .run();
    const row = sessionRow(db, SRC);
    const anchor = resolveEditAnchor(
      row?.messages as never,
      row?.transcript as never,
      `${T2}-user`,
    );
    expect(anchor.ok).toBe(true);
    if (!anchor.ok) return;

    const result = truncateAgentConversation(db, {
      projectId: "p1",
      sessionId: SRC,
      transcriptIndex: anchor.transcriptIndex,
      providerIndex: anchor.providerIndex,
    });
    expect(result.removedTurnIds).toEqual([T2, T3]);
    expect(result.removedMessageIds).toEqual([
      `${T2}-user`,
      `${T2}-assistant`,
      `${T3}-user`,
      `${T3}-assistant`,
    ]);
    const after = sessionRow(db, SRC);
    expect((after?.messages as unknown[]).length).toBe(anchor.providerIndex);
    const transcript = after?.transcript as {
      messages: unknown[];
      turn: unknown;
      revision: number;
    };
    expect(transcript.messages).toHaveLength(2);
    expect(transcript.turn).toBeNull();
    expect(transcript.revision).toBe(10);
    const pins = db
      .select()
      .from(agentContextPins)
      .where(eq(agentContextPins.sessionId, SRC))
      .all();
    expect(pins.map((p) => p.messageId)).toEqual([`${T1}-user`]);
    const candidates = db
      .select()
      .from(agentDecisionCandidates)
      .where(eq(agentDecisionCandidates.sessionId, SRC))
      .all();
    expect(candidates.map((c) => c.id)).toEqual([`cand_${SRC}_b`]);
  });
});
