import { join } from "node:path";
import {
  type ToolApprovalContext,
  type ToolContext,
  buildAgentToolRegistry,
  createToolApprovalCredential,
} from "@markartland/agent";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtureContext = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("./context", () => ({ serverContext: () => fixtureContext.value }));
import { stateAccess } from "./agent";
import { auditedStateAccess } from "./audit/auditTurn";
import { writeEpisodeStoryboardRows } from "./storyboardWrite";

const secret = "audit-storyboard-secret";
const row = {
  sceneNo: 1,
  order: 0,
  visualPrompt: "新镜头",
  shotSize: "medium",
  cameraMovement: "static",
  lighting: "室内白天，窗侧自然光",
  cameraPosition: "与角色同高，正前方",
  videoDesc: {},
};
let db: MarkArtLandDb;
let storyboardId: string;
let requested: Parameters<NonNullable<ToolApprovalContext["request"]>>[0] | undefined;

function context(): ToolContext {
  return {
    projectId: "project-A",
    sessionId: "audit-storyboard-session",
    state: stateAccess("project-A"),
    enqueueInjection: () => {},
    runSubagent: async () => "",
    approval: {
      hmacSecret: secret,
      request: async (input) => {
        requested = input;
        return {
          ...input,
          requestId: "audit-storyboard-request",
          status: "requested",
          expiresAt: Date.now() + 60_000,
        };
      },
    },
  };
}

const options = {
  turnId: "audit-storyboard-turn",
  toolCallId: "audit-storyboard-call",
  policy: { allowed: ["write_project_state", "write_storyboard_rows"] },
};
function credential(expiresAt = Date.now() + 60_000) {
  if (!requested) throw new Error("未生成审批请求");
  const { toolArgs: _toolArgs, ...binding } = requested;
  return createToolApprovalCredential(
    { ...binding, requestId: "audit-storyboard-request", status: "approved", expiresAt },
    secret,
  );
}

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  fixtureContext.value = { db, taskCenter: new TaskCenter(db, { pollMs: 100_000 }) };
  requested = undefined;
  db.insert(users)
    .values({ id: "usr-A", name: "用户", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project-A", userId: "usr-A", name: "项目", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "episode-A",
      projectId: "project-A",
      episode: 1,
      name: "第一集",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  writeEpisodeStoryboardRows(
    db,
    "project-A",
    { id: "episode-A", episode: 1 },
    [{ ...row, visualPrompt: "旧镜头" }],
    { replace: true },
  );
  storyboardId = db.select().from(storyboards).all()[0]!.id;
});

// 事故与验收：docs/fixlog/2026-09-30-audit-agent-chain.md（F-B2-003）。
describe("regression: 分镜审批按实际替换效果判断（2026-09-30）", () => {
  it.each(["implicit", "specialized", "references"])(
    "已有内容的 %s 替换暂停且不产生副作用",
    async (variant) => {
      if (variant === "references") {
        db.insert(assets)
          .values({
            id: "asset-A",
            projectId: "project-A",
            name: "角色",
            type: "character",
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
        db.insert(storyboardAssets)
          .values({
            id: "ref-A",
            projectId: "project-A",
            storyboardId,
            assetId: "asset-A",
            assetKind: "asset",
            order: 0,
          })
          .run();
      }
      const toolName = variant === "specialized" ? "write_storyboard_rows" : "write_project_state";
      const args =
        variant === "specialized"
          ? { scriptEpisodeId: "episode-A", rows: [row] }
          : variant === "references"
            ? { kind: "storyboard_assets", data: { storyboardId, assetIds: [] } }
            : { kind: "storyboards", data: { scriptEpisodeId: "episode-A", rows: [row] } };
      const beforeRows = db.select().from(storyboards).all();
      const beforeRefs = db.select().from(storyboardAssets).all();
      expect(
        await buildAgentToolRegistry().execute(toolName, args, context(), options),
      ).toMatchObject({ error: { code: "approval_required" } });
      expect(db.select().from(storyboards).all()).toEqual(beforeRows);
      expect(db.select().from(storyboardAssets).all()).toEqual(beforeRefs);
    },
  );

  it("批准绑定完整参数和作者版本，等待期间编辑后不能重放旧批准", async () => {
    const tools = buildAgentToolRegistry();
    const args = { scriptEpisodeId: "episode-A", rows: [row] };
    const ctx = context();
    expect(await tools.execute("write_storyboard_rows", args, ctx, options)).toMatchObject({
      error: { code: "approval_required" },
    });
    const approved = credential();
    db.update(storyboards)
      .set({ visualPrompt: "用户在等待期间改过" })
      .where(eq(storyboards.id, storyboardId))
      .run();
    expect(
      await tools.execute("write_storyboard_rows", args, ctx, {
        ...options,
        approvalCredential: approved,
      }),
    ).toMatchObject({ error: { code: "approval_replay" } });
    expect(db.select().from(storyboards).all()[0]?.visualPrompt).toBe("用户在等待期间改过");
  });

  it("第一次创建和有 id 的无破坏更新正常", async () => {
    const tools = buildAgentToolRegistry();
    expect(
      await tools.execute(
        "write_project_state",
        {
          kind: "storyboards",
          data: { scriptEpisodeId: "episode-A", rows: [{ ...row, id: storyboardId }] },
        },
        context(),
        options,
      ),
    ).not.toMatchObject({ error: { code: "approval_required" } });
    db.insert(scriptEpisodes)
      .values({
        id: "episode-new",
        projectId: "project-A",
        episode: 2,
        name: "第二集",
        structured: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      await tools.execute(
        "write_storyboard_rows",
        { scriptEpisodeId: "episode-new", rows: [row] },
        context(),
        options,
      ),
    ).not.toHaveProperty("error");
  });

  it("注册表校验后到写入前目标变化，审计包装保留版本令牌并拒绝写入", async () => {
    const registry = buildAgentToolRegistry();
    const args = { scriptEpisodeId: "episode-A", rows: [row] };
    const ctx = context();
    await registry.execute("write_storyboard_rows", args, ctx, options);
    const approved = credential();
    const original = ctx.state.write;
    ctx.state = auditedStateAccess(
      { event: vi.fn() } as unknown as Parameters<typeof auditedStateAccess>[0],
      {
        ...ctx.state,
        write: async (kind, data, action, writeOptions) => {
          db.update(storyboards)
            .set({ visualPrompt: "紧邻执行的用户编辑" })
            .where(eq(storyboards.id, storyboardId))
            .run();
          return original(kind, data, action, writeOptions);
        },
      },
    );
    expect(
      await registry.execute("write_storyboard_rows", args, ctx, {
        ...options,
        approvalCredential: approved,
      }),
    ).toMatchObject({ error: "approval_replay" });
    expect(db.select().from(storyboards).all()).toHaveLength(1);
    expect(db.select().from(storyboards).all()[0]?.id).toBe(storyboardId);
    expect(db.select().from(storyboards).all()[0]?.visualPrompt).toBe("紧邻执行的用户编辑");
  });

  it("正确批准执行，参数变化或过期批准不执行", async () => {
    const tools = buildAgentToolRegistry();
    const args = { scriptEpisodeId: "episode-A", rows: [row] };
    const ctx = context();
    await tools.execute("write_storyboard_rows", args, ctx, options);
    const approved = credential();
    expect(
      await tools.execute(
        "write_storyboard_rows",
        { ...args, rows: [{ ...row, visualPrompt: "另一个操作" }] },
        ctx,
        { ...options, approvalCredential: approved },
      ),
    ).toMatchObject({ error: { code: "approval_signature_mismatch" } });
    expect(
      await tools.execute("write_storyboard_rows", args, ctx, {
        ...options,
        approvalCredential: credential(1),
      }),
    ).toMatchObject({ error: { code: "approval_expired" } });
    expect(
      await tools.execute("write_storyboard_rows", args, ctx, {
        ...options,
        approvalCredential: approved,
      }),
    ).not.toHaveProperty("error");
    expect(db.select().from(storyboards).all()[0]?.visualPrompt).toBe("新镜头");
  });
});
