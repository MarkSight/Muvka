import {
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  eq,
  projects,
  providerConfigs,
  scriptEpisodeAssets,
  scriptEpisodes,
  users,
} from "@markartland/db";
import { and } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

/**
 * 全链路集成回归（20260702-衍生资产确定性任务入口）：
 * 入队 → 真实 TaskCenter worker（registerWorkers 注册的 creative_document_generation）
 * → runBackgroundAgentSkill 的真实 AgentSession（/derive-assets 斜杠激活 + 技能注入）
 * → 真实守卫状态写入（agent.ts derived_assets 写路径 + 本集 scriptEpisodeAssets 链接）
 * → 完成校验（本集衍生链接 > 0）→ 任务 succeeded。
 * 只有 LLM 调用被脚本化（第一轮 write_project_state 工具调用，第二轮收尾文本），
 * 其余全部走生产代码路径。
 */

// 数据目录隔离必须先于任何模块导入（auditOwner/skills 会在首次使用时解析 dataPath）。
// vi.hoisted 在模块 import 初始化前执行，不能引用顶层 import，须自行动态导入。
await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.MARKARTLAND_DATA_DIR = mkdtempSync(join(tmpdir(), "markartland-derive-integration-"));
});

const script = vi.hoisted(() => ({ agentRounds: 0 }));

vi.mock("./llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm")>();
  return {
    ...actual,
    buildRecordingLlmClient: (_db: unknown, _projectId: string, source: string) => ({
      call: async () => {
        // 后台技能会话之外的调用（如 autoEnqueue 的提示词任务）返回空文本即可。
        if (source !== "agent_chat") {
          return { text: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
        }
        script.agentRounds += 1;
        if (script.agentRounds === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "call_write_1",
                name: "write_project_state",
                arguments: {
                  kind: "derived_assets",
                  action: "create",
                  data: {
                    scriptEpisodeId: "sep_1",
                    baseAssetId: "ast_1",
                    name: "夜行装",
                    prompt: "深色紧身夜行服 · 黑色兜帽",
                    kind: "outfit",
                  },
                },
              },
            ],
            usage: { promptTokens: 1, completionTokens: 1 },
          };
        }
        return {
          text: "已完成衍生资产写入，共 1 条",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    }),
  };
});

import { serverContext } from "./context";
import { enqueueCreativeDocumentGeneration } from "./creativeDocumentTasks";

describe("regression: 衍生资产分析后台任务全链路（20260702-衍生资产确定性任务入口）", () => {
  it("入队后由任务中心驱动真实技能会话写入衍生资产并建立本集链接，任务成功", async () => {
    const { db, taskCenter } = serverContext();
    const timestamp = 1;
    db.insert(users)
      .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: timestamp })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Integration",
        defaultTextModel: "openai-compatible::custom",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pc_text",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1", apiKey: "test" },
        enabledModels: ["custom"],
      })
      .run();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_1",
        projectId: "prj_1",
        episode: 1,
        name: "第一集",
        content: "主角进入车站并发现目标。",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "⑦衍生资产预划：林岚·夜行装",
        updatedAt: timestamp,
      })
      .run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "调查员",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_base",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: timestamp,
      })
      .run();

    const { task } = enqueueCreativeDocumentGeneration(db, taskCenter, "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });
    expect(task.payload).toMatchObject({ skill: "derive-assets", episodeId: "sep_1" });

    const finalTask = await vi.waitFor(
      () => {
        const row = taskCenter.get(task.id);
        if (!row || row.state === "pending" || row.state === "running") {
          throw new Error(`task still ${row?.state ?? "missing"}`);
        }
        return row;
      },
      { timeout: 30000, interval: 250 },
    );

    expect({ state: finalTask.state, failureReason: finalTask.failureReason ?? null }).toEqual({
      state: "succeeded",
      failureReason: null,
    });
    // 真实写路径落库：衍生行存在且已链接到本集（完成校验依赖的就是这条链接）。
    const derivedRows = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, "prj_1"))
      .all();
    expect(derivedRows).toHaveLength(1);
    expect(derivedRows[0]).toMatchObject({ baseAssetId: "ast_1", name: "夜行装" });
    const links = db
      .select()
      .from(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.scriptEpisodeId, "sep_1"),
          eq(scriptEpisodeAssets.assetKind, "derived_asset"),
        ),
      )
      .all();
    expect(links).toHaveLength(1);
    expect(links[0]?.assetId).toBe(derivedRows[0]?.id);
    // 技能会话确实经历了「工具轮 + 收尾轮」两轮，而不是绕过技能直接完成。
    expect(script.agentRounds).toBe(2);
  }, 40000);
});
