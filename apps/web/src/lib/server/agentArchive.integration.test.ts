import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ProjectStateAccess,
  type ToolContext,
  type ToolRegistry,
  buildAgentToolRegistry,
  runToolLoop,
  skillActivationOptions,
} from "@muvka/agent";
import {
  type MuvkaDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  createDb,
  creativeMemory,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { FileSkillSource, builtinLibraryDir } from "@muvka/skills";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
const archiveWriteFault = vi.hoisted(() => ({ rename: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (archiveWriteFault.rename) throw new Error("archive rename fixture failure");
      return fs.renameSync(...args);
    },
  };
});

// Data Root 必须在 agent/audit owner 首次加载前隔离，防止测试触及真实用户归档。
const isolated = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const previousDataDir = process.env.MUVKA_DATA_DIR;
  const root = mkdtempSync(join(tmpdir(), "agent archive integration "));
  process.env.MUVKA_DATA_DIR = root;
  return { previousDataDir, root };
});

import { getAgentSession, registerProductionAgentTools, saveAgentSession } from "./agent";
import {
  listAgentArchiveChunks,
  readAgentArchiveChunk,
  searchAgentArchive,
  writeAgentArchiveChunk,
} from "./agentArchive";
import { purgeProject } from "./projectDeletion";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const serverGlobal = globalThis as unknown as {
  __muvka?: { db: MuvkaDb; taskCenter: TaskCenter };
};
const previousServerContext = serverGlobal.__muvka;

type StoredChunk = { path: string; topics: string; createdAt: number };

function makeDb(): { db: MuvkaDb; taskCenter: TaskCenter } {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  const taskCenter = new TaskCenter(db, { pollMs: 100_000 });
  serverGlobal.__muvka = { db, taskCenter };
  return { db, taskCenter };
}

function seedUserAndProjects(db: MuvkaDb, projectIds: string[]): void {
  db.insert(users)
    .values({
      id: "usr_archive",
      name: "Archive User",
      passwordHash: "hash",
      locale: "zh",
      createdAt: 1,
    })
    .run();
  for (const [index, projectId] of projectIds.entries()) {
    db.insert(projects)
      .values({
        id: projectId,
        userId: "usr_archive",
        name: `Project ${index + 1}`,
        createdAt: index + 1,
        updatedAt: index + 1,
      })
      .run();
  }
}

function writeChunk(
  projectId: string,
  filename: string,
  content: string,
): { full: string; ref: string } {
  const ref = `projects/${projectId}/chunks/${filename}`;
  const full = join(isolated.root, ...ref.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return { full, ref };
}

function archiveMarkdown(content: string): string {
  return `### user\n${content}\n\n### assistant\nacknowledged`;
}

function seedSession(
  db: MuvkaDb,
  input: {
    id: string;
    projectId: string;
    title: string;
    chunks: unknown[];
    deletedAt?: number;
    createdAt?: number;
    updatedAt?: number;
  },
): void {
  db.insert(agentSessions)
    .values({
      id: input.id,
      projectId: input.projectId,
      systemPrompt: "",
      messages: [],
      chunks: input.chunks as StoredChunk[],
      model: "",
      title: input.title,
      deletedAt: input.deletedAt ?? 0,
      createdAt: input.createdAt ?? 1,
      updatedAt: input.updatedAt ?? 1,
    })
    .run();
}

function seedAvailableSession(
  db: MuvkaDb,
  input: {
    id: string;
    projectId: string;
    title: string;
    topics: string;
    content: string;
    createdAt: number;
  },
): void {
  const file = writeChunk(input.projectId, `${input.id}.md`, archiveMarkdown(input.content));
  seedSession(db, {
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    chunks: [{ path: file.ref, topics: input.topics, createdAt: input.createdAt }],
    updatedAt: input.createdAt,
  });
}

function toolContext(projectId: string, sessionId: string, state: ProjectStateAccess): ToolContext {
  return {
    projectId,
    sessionId,
    state,
    enqueueInjection: () => {},
    runSubagent: async () => "",
  };
}

afterEach(() => {
  archiveWriteFault.rename = false;
  serverGlobal.__muvka = previousServerContext;
});

afterAll(() => {
  serverGlobal.__muvka = previousServerContext;
  rmSync(isolated.root, { recursive: true, force: true });
  if (isolated.previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = isolated.previousDataDir;
});

describe("Agent 归档集中行为契约", () => {
  it("regression: 全部26个内置tool_commit技能没有提交证据不能完成（2026-09-30）", async () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const registry = buildAgentToolRegistry(source);
    registerProductionAgentTools(registry);
    const commits = source
      .all()
      .filter((skill) => skill.enabled && skill.completion === "tool_commit");
    expect(commits).toHaveLength(26);
    const state: ProjectStateAccess = {
      read: async () => ({}),
      write: async () => ({}),
      searchMemory: async () => [],
      createTask: async () => ({}),
      cancelTask: async () => ({}),
      cancelAllTasks: async () => ({}),
    };
    for (const skill of commits) {
      expect(skill.requiredTools?.length, skill.name).toBeGreaterThan(0);
      await expect(
        runToolLoop({
          system: skill.instructions,
          messages: [],
          registry,
          context: toolContext("audit-project", "audit-session", state),
          policy: skillActivationOptions(skill)?.tools,
          requiredTools: skill.requiredTools,
          completion: skill.completion,
          maxRounds: 4,
          scope: skill.name,
          call: async () => ({
            text: "未提交草稿",
            toolCalls: [],
            usage: { promptTokens: 1, completionTokens: 1 },
          }),
        }),
        skill.name,
      ).rejects.toMatchObject({ code: "incomplete" });
    }
  });

  // 事故与验收：docs/fixlog/2026-09-30-audit-agent-chain.md（F-E2-003）。
  it("regression: 超过1MiB中文原文压缩后仍可分片回查（2026-09-30）", async () => {
    const { db } = makeDb();
    const projectId = "prj_archive_large_audit";
    const sessionId = "ses-large-audit";
    seedUserAndProjects(db, [projectId]);
    seedSession(db, { id: sessionId, projectId, title: "large", chunks: [] });
    const { session } = getAgentSession(projectId, sessionId);
    const host = session as unknown as {
      llm: import("@muvka/agent").LlmClient;
      keepRecent: number;
    };
    host.keepRecent = 1;
    host.llm = {
      call: async (input) => ({
        text:
          input.purpose === "compression"
            ? "<topics>archive</topics><summary>compressed</summary>"
            : "ack",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      }),
    };
    const original = `${"中文🙂".repeat(220_000)}跨块唯一回查词`;
    await session.send(original);
    await session.compress();
    saveAgentSession(projectId, sessionId);
    expect(session.archivedChunks).toHaveLength(1);
    expect(listAgentArchiveChunks(db, { projectId }).items[0]?.availability).toBe("available");
    let offsetChars = 0;
    let recalled = "";
    for (let index = 0; index < 100; index++) {
      const page = readAgentArchiveChunk(db, {
        projectId,
        sessionId,
        chunkIndex: 0,
        offsetChars,
        maxChars: 24_000,
      });
      expect(page.availability).toBe("available");
      if (page.availability !== "available") throw new Error("archive unavailable");
      expect(page.content).not.toContain("�");
      recalled += page.content;
      if (page.nextOffsetChars === null) break;
      expect(page.nextOffsetChars).toBeGreaterThan(offsetChars);
      offsetChars = page.nextOffsetChars;
    }
    expect(recalled).toContain(original);
    expect(
      searchAgentArchive(db, { projectId, query: "跨块唯一回查词" }).items[0]?.snippet,
    ).toContain("跨块唯一回查词");
  });

  it("regression: 归档发布失败保留正文和旧chunk，UTF8跨块路径脱敏（2026-09-30）", async () => {
    const { db } = makeDb();
    const projectId = "prj_archive_atomic_audit";
    const sessionId = "ses-atomic-audit";
    seedUserAndProjects(db, [projectId]);
    const body = `${"🙂中文".repeat(8000)} ${isolated.root}/source.txt ${"x".repeat(70_000)} C:\\private\\${"x".repeat(70_000)} end`;
    const old = writeChunk(projectId, "old-large.md", archiveMarkdown(body));
    seedSession(db, {
      id: sessionId,
      projectId,
      title: "old",
      chunks: [{ path: old.ref, topics: "old", createdAt: 1 }],
    });
    const { session } = getAgentSession(projectId, sessionId);
    const host = session as unknown as {
      llm: import("@muvka/agent").LlmClient;
      keepRecent: number;
    };
    host.keepRecent = 1;
    host.llm = {
      call: async (input) => ({
        text: input.purpose === "compression" ? "<summary>summary</summary>" : "ack",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      }),
    };
    await session.send("保留原始草稿");
    const before = JSON.stringify(session.serialize());
    archiveWriteFault.rename = true;
    await expect(session.compress()).rejects.toThrow("archive rename fixture failure");
    expect(JSON.stringify(session.serialize())).toBe(before);
    expect(existsSync(old.full)).toBe(true);
    archiveWriteFault.rename = false;
    const read = readAgentArchiveChunk(db, {
      projectId,
      sessionId,
      chunkIndex: 0,
      offsetChars: 31_990,
      maxChars: 24000,
    });
    expect(read.availability).toBe("available");
    if (read.availability === "available") {
      expect(read.content).toContain("[local-path-redacted]");
      expect(read.content).not.toContain(isolated.root);
      expect(read.content).not.toContain("�");
    }
    const pathMatch = searchAgentArchive(db, { projectId, query: "end" });
    expect(pathMatch.items[0]?.snippet).not.toContain("C:\\private");
    // 格式验证失败没有引用可发布，也不会覆盖任何旧正文。
    expect(() => writeAgentArchiveChunk(projectId, "not an archive")).toThrow("legacy_format");
    expect(existsSync(old.full)).toBe(true);
  });

  it("按 session、title、topic、content substring 列举和检索，并执行稳定分页与读取限长", () => {
    const { db } = makeDb();
    const projectId = "prj_archive_metadata";
    seedUserAndProjects(db, [projectId]);
    const sessions = [
      {
        id: "ses-session-needle",
        title: "Ordinary title",
        topics: "ordinary topic",
        content: "pagination-shared ordinary content",
      },
      {
        id: "ses-title",
        title: "Title Needle",
        topics: "ordinary topic",
        content: "pagination-shared ordinary content",
      },
      {
        id: "ses-topic",
        title: "Ordinary title",
        topics: "Topic Needle",
        content: "pagination-shared ordinary content",
      },
      {
        id: "ses-content",
        title: "Ordinary title",
        topics: "ordinary topic",
        content: "pagination-shared Content Needle followed by a long archive body",
      },
    ];
    for (const [index, session] of sessions.entries()) {
      seedAvailableSession(db, {
        ...session,
        projectId,
        createdAt: 100 - index,
      });
    }

    const listed = listAgentArchiveChunks(db, { projectId, offset: -4, limit: 999 });
    expect(listed).toMatchObject({ offset: 0, limit: 50, total: 4, hasMore: false });
    expect(listed.items.every((item) => item.availability === "available")).toBe(true);

    for (const [query, expectedSessionId] of [
      ["session-needle", "ses-session-needle"],
      ["title needle", "ses-title"],
      ["topic needle", "ses-topic"],
      ["content needle", "ses-content"],
    ] as const) {
      const result = searchAgentArchive(db, { projectId, query });
      expect(result.items.map((item) => item.sessionId)).toEqual([expectedSessionId]);
      expect(result.items[0]).toMatchObject({ availability: "available", chunkIndex: 0 });
    }

    const firstPage = searchAgentArchive(db, {
      projectId,
      query: "pagination-shared",
      offset: 0,
      limit: 2,
    });
    const secondPage = searchAgentArchive(db, {
      projectId,
      query: "pagination-shared",
      offset: firstPage.nextOffset ?? 0,
      limit: 2,
    });
    expect(firstPage).toMatchObject({ total: 4, hasMore: true, nextOffset: 2 });
    expect(secondPage).toMatchObject({ total: 4, hasMore: false, nextOffset: null });
    expect([...firstPage.items, ...secondPage.items].map((item) => item.sessionId)).toEqual(
      sessions.map((session) => session.id),
    );

    const read = readAgentArchiveChunk(db, {
      projectId,
      sessionId: "ses-content",
      chunkIndex: 0,
      maxChars: 16,
    });
    expect(read).toMatchObject({ availability: "available", truncated: true });
    expect(read.availability === "available" ? read.content.length : 0).toBe(16);
  });

  it("两会话共享同一归档引用时列表与检索只出现一次，归属最早创建的会话（D-1009）", () => {
    const { db } = makeDb();
    const projectId = "prj_archive_shared";
    seedUserAndProjects(db, [projectId]);
    const shared = writeChunk(projectId, "shared.md", archiveMarkdown("共享块独有检索词"));
    const own = writeChunk(projectId, "own.md", archiveMarkdown("分支自有检索词"));
    seedSession(db, {
      id: "ses-origin",
      projectId,
      title: "origin",
      createdAt: 10,
      updatedAt: 30,
      chunks: [{ path: shared.ref, topics: "shared", createdAt: 5 }],
    });
    seedSession(db, {
      id: "ses-branch",
      projectId,
      title: "branch",
      createdAt: 20,
      updatedAt: 40,
      chunks: [
        { path: shared.ref, topics: "shared", createdAt: 5 },
        { path: own.ref, topics: "own", createdAt: 6 },
      ],
    });

    const listed = listAgentArchiveChunks(db, { projectId });
    expect(listed.total).toBe(2);
    const sharedEntries = listed.items.filter((item) => item.topics === "shared");
    expect(sharedEntries).toHaveLength(1);
    expect(sharedEntries[0]?.sessionId).toBe("ses-origin");
    expect(listed.items.filter((item) => item.sessionId === "ses-branch")).toHaveLength(1);
    expect(searchAgentArchive(db, { projectId, query: "共享块独有检索词" }).items).toHaveLength(1);
  });

  it("兼容 portable ref 与历史 Data Root 绝对引用，并遮蔽 metadata/content 中的本地路径", () => {
    const { db } = makeDb();
    const projectId = "prj_archive_compat";
    seedUserAndProjects(db, [projectId]);
    const portable = writeChunk(
      projectId,
      "portable.md",
      archiveMarkdown(`portable body at ${isolated.root}/private/source.txt`),
    );
    writeChunk(
      projectId,
      "legacy.md",
      archiveMarkdown("legacy body at ${isolated.root}/private/source.txt"),
    );
    seedSession(db, {
      id: "ses-compat",
      projectId,
      title: `Session from ${isolated.root}/session.json`,
      chunks: [
        {
          path: portable.ref,
          topics: `portable ${isolated.root}/topics.json`,
          createdAt: 2,
        },
        {
          path: `${isolated.root}/projects/${projectId}/chunks/legacy.md`,
          topics: `legacy file://${isolated.root}/topics.json`,
          createdAt: 1,
        },
      ],
      updatedAt: 2,
    });

    const listed = listAgentArchiveChunks(db, { projectId });
    expect(listed.items).toHaveLength(2);
    expect(listed.items.every((item) => item.availability === "available")).toBe(true);

    const portableRead = readAgentArchiveChunk(db, {
      projectId,
      sessionId: "ses-compat",
      chunkIndex: 0,
    });
    const legacyRead = readAgentArchiveChunk(db, {
      projectId,
      sessionId: "ses-compat",
      chunkIndex: 1,
    });
    expect(portableRead).toMatchObject({ availability: "available", chunkIndex: 0 });
    expect(legacyRead).toMatchObject({ availability: "available", chunkIndex: 1 });

    const exposed = JSON.stringify({ listed, portableRead, legacyRead });
    expect(exposed).toContain("[local-path-redacted]");
    expect(exposed).not.toContain(isolated.root);
    expect(exposed).not.toContain(".muvka/projects");
  });

  it("拒绝路径穿越、symlink 逃逸、跨 project 引用与跨 project session 读取", () => {
    const { db } = makeDb();
    const projectId = "prj_archive_secure";
    const otherProjectId = "prj_archive_other";
    seedUserAndProjects(db, [projectId, otherProjectId]);
    const other = writeChunk(
      otherProjectId,
      "other.md",
      archiveMarkdown("secret only other project can read"),
    );
    const link = join(isolated.root, "projects", projectId, "chunks", "escape-link.md");
    mkdirSync(dirname(link), { recursive: true });
    let hasSymlink = true;
    try {
      symlinkSync(other.full, link);
    } catch {
      hasSymlink = false;
    }

    seedSession(db, {
      id: "ses-security",
      projectId,
      title: "security cases",
      chunks: [
        {
          path: `projects/${projectId}/chunks/../../${otherProjectId}/chunks/other.md`,
          topics: "security traversal",
          createdAt: 3,
        },
        ...(hasSymlink
          ? [
              {
                path: `projects/${projectId}/chunks/escape-link.md`,
                topics: "security symlink",
                createdAt: 2,
              },
            ]
          : []),
        {
          path: other.ref,
          topics: "security cross-project",
          createdAt: 1,
        },
      ],
      updatedAt: 3,
    });
    seedAvailableSession(db, {
      id: "ses-other-project",
      projectId: otherProjectId,
      title: "other project session",
      topics: "secret metadata",
      content: "secret only other project can read",
      createdAt: 4,
    });

    const security = searchAgentArchive(db, { projectId, query: "security" });
    expect(
      security.items.map((item) =>
        item.availability === "unavailable" ? item.unavailableReason : "unexpected_available",
      ),
    ).toEqual(
      hasSymlink
        ? ["invalid_reference", "project_mismatch", "project_mismatch"]
        : ["invalid_reference", "project_mismatch"],
    );
    expect(searchAgentArchive(db, { projectId, query: "secret only other" }).total).toBe(0);
    expect(
      readAgentArchiveChunk(db, {
        projectId,
        sessionId: "ses-other-project",
        chunkIndex: 0,
      }),
    ).toEqual({
      availability: "unavailable",
      sessionId: "ses-other-project",
      chunkIndex: 0,
      unavailableReason: "session_unavailable",
    });
    expect(listAgentArchiveChunks(db, { projectId: `../${otherProjectId}` }).items).toEqual([]);
  });

  it("metadata 缺失、文件丢失和旧格式均显式 unavailable，且不阻断同批有效结果", () => {
    const { db } = makeDb();
    const projectId = "prj_archive_unavailable";
    seedUserAndProjects(db, [projectId]);
    seedSession(db, {
      id: "ses-metadata-missing",
      projectId,
      title: "degraded metadata",
      chunks: [null],
      updatedAt: 4,
    });
    seedSession(db, {
      id: "ses-file-missing",
      projectId,
      title: "degraded missing file",
      chunks: [
        {
          path: `projects/${projectId}/chunks/not-found.md`,
          topics: "degraded",
          createdAt: 3,
        },
      ],
      updatedAt: 3,
    });
    const legacy = writeChunk(projectId, "legacy-format.md", "old archive without role headings");
    seedSession(db, {
      id: "ses-legacy-format",
      projectId,
      title: "degraded legacy format",
      chunks: [{ path: legacy.ref, topics: "degraded", createdAt: 2 }],
      updatedAt: 2,
    });
    seedAvailableSession(db, {
      id: "ses-still-available",
      projectId,
      title: "degraded but available",
      topics: "degraded",
      content: "current format remains readable",
      createdAt: 1,
    });

    const result = searchAgentArchive(db, { projectId, query: "degraded" });
    expect(
      result.items.map((item) => [
        item.sessionId,
        item.availability,
        item.availability === "unavailable" ? item.unavailableReason : undefined,
      ]),
    ).toEqual([
      ["ses-metadata-missing", "unavailable", "metadata_missing"],
      ["ses-file-missing", "unavailable", "file_missing"],
      ["ses-legacy-format", "unavailable", "legacy_format"],
      ["ses-still-available", "available", undefined],
    ]);
    expect(
      readAgentArchiveChunk(db, {
        projectId,
        sessionId: "ses-metadata-missing",
        chunkIndex: 0,
      }),
    ).toMatchObject({ availability: "unavailable", unavailableReason: "metadata_missing" });
    expect(
      readAgentArchiveChunk(db, {
        projectId,
        sessionId: "ses-file-missing",
        chunkIndex: 0,
      }),
    ).toMatchObject({ availability: "unavailable", unavailableReason: "file_missing" });
    expect(
      readAgentArchiveChunk(db, {
        projectId,
        sessionId: "ses-legacy-format",
        chunkIndex: 0,
      }),
    ).toMatchObject({ availability: "unavailable", unavailableReason: "legacy_format" });
  });

  it("从真实 tool registry 经 Agent host state.read 到 archive owner，并保留 creative memory LIKE owner", async () => {
    const { db } = makeDb();
    const projectId = "prj_archive_host_chain";
    const otherProjectId = "prj_archive_host_other";
    seedUserAndProjects(db, [projectId, otherProjectId]);
    seedAvailableSession(db, {
      id: "ses-host-chain",
      projectId,
      title: "Host Chain Archive",
      topics: "host-chain-topic",
      content: "host-chain-content",
      createdAt: 1,
    });
    db.insert(creativeMemory)
      .values([
        {
          id: "mem-host-alpha",
          projectId,
          kind: "project_setting",
          title: "alpha",
          content: "lowercase alpha memory",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "mem-host-beta",
          projectId,
          kind: "project_setting",
          title: "beta",
          content: "unrelated beta memory",
          createdAt: 2,
          updatedAt: 2,
        },
        {
          id: "mem-other-alpha",
          projectId: otherProjectId,
          kind: "project_setting",
          title: "other",
          content: "lowercase alpha memory",
          createdAt: 3,
          updatedAt: 3,
        },
      ])
      .run();

    const { session } = getAgentSession(projectId, "ses-host-chain");
    const host = session as unknown as { tools: ToolRegistry; state: ProjectStateAccess };
    const context = toolContext(projectId, session.sessionId, host.state);
    const searched = (await host.tools.execute(
      "search_agent_archive",
      { query: "host-chain-content" },
      context,
    )) as { items: Array<{ sessionId: string; snippet: string }>; total: number };
    expect(searched.total).toBe(1);
    expect(searched.items[0]).toMatchObject({ sessionId: "ses-host-chain" });
    expect(searched.items[0]?.snippet).toContain("host-chain-content");

    const read = (await host.tools.execute(
      "read_agent_archive_chunk",
      { sessionId: "ses-host-chain", chunkIndex: 0, maxChars: 24 },
      context,
    )) as { availability: string; content: string; sessionId: string };
    expect(read).toMatchObject({ availability: "available", sessionId: "ses-host-chain" });
    expect(read.content).toHaveLength(24);

    const memories = (await host.tools.execute(
      "search_creative_memory",
      { query: "ALPHA" },
      context,
    )) as Array<{ id: string }>;
    expect(memories.map((memory) => memory.id)).toEqual(["mem-host-alpha"]);
  });

  it("project purge 删除本项目 candidate、pin、decision、session 与 archive 文件但保留其他项目", () => {
    const { db, taskCenter } = makeDb();
    const projectId = "prj_archive_purge";
    const otherProjectId = "prj_archive_purge_other";
    seedUserAndProjects(db, [projectId, otherProjectId]);
    const ownedChunk = writeChunk(projectId, "owned.md", archiveMarkdown("owned archive"));
    const otherChunk = writeChunk(
      otherProjectId,
      "other.md",
      archiveMarkdown("other archive remains"),
    );
    seedSession(db, {
      id: "ses-purge-owned",
      projectId,
      title: "owned",
      chunks: [{ path: ownedChunk.ref, topics: "owned", createdAt: 1 }],
    });
    seedSession(db, {
      id: "ses-purge-other",
      projectId: otherProjectId,
      title: "other",
      chunks: [{ path: otherChunk.ref, topics: "other", createdAt: 1 }],
    });
    db.insert(creativeMemory)
      .values([
        {
          id: "mem-purge-owned",
          projectId,
          kind: "decision",
          title: "owned decision",
          content: "owned",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "mem-purge-other",
          projectId: otherProjectId,
          kind: "decision",
          title: "other decision",
          content: "other",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(agentDecisionCandidates)
      .values({
        id: "candidate-purge-owned",
        projectId,
        sessionId: "ses-purge-owned",
        turnId: "turn-purge",
        fingerprint: "fingerprint-purge",
        decisionKey: "decision-purge",
        title: "candidate",
        content: "candidate content",
        status: "confirmed",
        confirmedMemoryId: "mem-purge-owned",
        confirmedAt: 1,
        confirmedBy: "usr_archive",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(agentContextPins)
      .values({
        id: "pin-purge-owned",
        projectId,
        sessionId: "ses-purge-owned",
        messageId: "message-purge",
        snapshot: "snapshot",
        contentHash: "hash",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = purgeProject(db, taskCenter, projectId, []);

    expect(result).toMatchObject({ ok: true, deletedFiles: 1 });
    expect(existsSync(ownedChunk.full)).toBe(false);
    expect(existsSync(otherChunk.full)).toBe(true);
    expect(db.select().from(agentDecisionCandidates).all()).toHaveLength(0);
    expect(db.select().from(agentContextPins).all()).toHaveLength(0);
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.projectId, projectId)).all(),
    ).toHaveLength(0);
    expect(
      db.select().from(creativeMemory).where(eq(creativeMemory.projectId, projectId)).all(),
    ).toHaveLength(0);
    expect(db.select().from(projects).where(eq(projects.id, projectId)).all()).toHaveLength(0);
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.projectId, otherProjectId)).all(),
    ).toHaveLength(1);
    expect(
      db.select().from(creativeMemory).where(eq(creativeMemory.projectId, otherProjectId)).all(),
    ).toHaveLength(1);
  });
});
