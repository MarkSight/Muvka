/**
 * 生成内修订验收：入队 → 真实 worker/技能会话 → schema/host/事务校验 → 模型收到证据后重提 → 完成。
 * 只有模型调用被脚本化；不替换分镜命令、检查器、工具循环、写守卫或任务完成判断。
 */
import {
  assets,
  episodeProductionWorkspaces,
  eq,
  projects,
  providerConfigs,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  users,
} from "@muvka/db";
import { afterAll, describe, expect, it, vi } from "vitest";

const isolated = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "muvka-storyboard-review-"));
  process.env.MUVKA_DATA_DIR = directory;
  return { directory };
});
const scripted = vi.hoisted(() => ({
  rounds: 0,
  repairId: "",
  inspect: (_input: unknown, _round: number) => {},
}));
const dialogueText = "请你现在立刻离开这里不要再回头看我也不要告诉任何人";

vi.mock("./llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm")>();
  return {
    ...actual,
    buildRecordingLlmClient: (_db: unknown, _projectId: string, source: string) => ({
      call: async (input: unknown) => {
        if (source !== "agent_chat")
          return { text: "", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
        const round = ++scripted.rounds;
        scripted.inspect(input, round);
        if (round > 2)
          return {
            text: "已完成并保存。",
            toolCalls: [],
            usage: { promptTokens: 1, completionTokens: 1 },
          };
        const rows = [
          {
            ...(scripted.repairId ? { id: scripted.repairId } : {}),
            sceneNo: 1,
            order: 0,
            durationSec: round === 1 ? 3 : 7,
            trackId: null,
            shotSize: "medium",
            cameraMovement: "push_in",
            lighting: "白天，室内窗光",
            cameraPosition: "角色同高，朝向入口",
            visualPrompt: "调查员走进车站观察四周",
            videoDescription: "调查员停下脚步，望向车站入口",
            subtitle: "",
            scene: "车站",
            characterAction: "停步并转头",
            soundEffects: [],
            emotion: "警惕",
            characterBindings: [
              { characterAssetId: "ast_1", effectiveAssetKind: "asset", stateNote: "" },
            ],
            dialogue: [
              {
                characterAssetId: "ast_1",
                speaker: "林岚",
                line: "请你现在立刻离开这里不要再回头看我也不要告诉任何人",
                kind: "dialogue",
              },
            ],
          },
        ];
        return {
          text: "",
          toolCalls: [
            {
              id: `review-${round}`,
              name: "write_storyboard_rows",
              arguments: { scriptEpisodeId: "sep_1", rows },
            },
            ...(round === 2
              ? [
                  {
                    id: "save-table",
                    name: "write_project_state",
                    arguments: {
                      kind: "episode_production_workspace",
                      action: "upsert",
                      data: {
                        scriptEpisodeId: "sep_1",
                        kind: "storyboard_table",
                        content: "| 镜号 | 时长 |\n|---|---|\n| 1-1 | 7s |",
                      },
                    },
                  },
                ]
              : []),
          ],
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    }),
  };
});
import { LlmExecutionError, buildAgentToolRegistry, runToolLoop } from "@muvka/agent";
import { stateAccess } from "./agent";
import { serverContext } from "./context";
import { enqueueCreativeDocumentGeneration } from "./creativeDocumentTasks";
import { collectStoryboardPlanFindings } from "./storyboardPlanFindings";

afterAll(async () => {
  const { taskCenter } = serverContext();
  taskCenter.stop();
  // 临时 Data Root 不与用户数据混用；数据库关闭由运行时测试进程负责。
  const { rm } = await import("node:fs/promises");
  await rm(isolated.directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
});

describe("分镜生成过程自检修订", () => {
  it("首稿被拒后模型收到镜头与时长证据，修订重提后任务才成功且零规划预警", async () => {
    const { db, taskCenter } = serverContext();
    db.insert(users)
      .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "P",
        episodeDurationSec: 30,
        createdAt: 1,
        updatedAt: 1,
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
        name: "EP1",
        content: dialogueText,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "调查员走进车站并说话。",
        updatedAt: 1,
      })
      .run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: 1,
      })
      .run();
    let sawFeedback = false;
    scripted.inspect = (input, round) => {
      if (round !== 2) return;
      const feedback = JSON.stringify(input);
      expect(feedback).toContain("dialogue_overflow");
      expect(feedback).toContain("rows[0]");
      expect(feedback).toContain("needMs");
      expect(feedback).toContain("clipMs");
      expect(db.select().from(storyboards).where(eq(storyboards.projectId, "prj_1")).all()).toEqual(
        [],
      );
      sawFeedback = true;
    };
    const { task } = enqueueCreativeDocumentGeneration(db, taskCenter, "prj_1", {
      target: "storyboard_table",
      episodeId: "sep_1",
    });
    const final = await vi.waitFor(
      () => {
        const current = taskCenter.get(task.id);
        if (!current || current.state === "pending" || current.state === "running")
          throw new Error("generation still active");
        return current;
      },
      { timeout: 30000, interval: 100 },
    );
    expect({ state: final.state, failureReason: final.failureReason }).toMatchObject({
      state: "succeeded",
      failureReason: null,
    });
    expect(sawFeedback).toBe(true);
    expect(scripted.rounds).toBe(3);
    expect(collectStoryboardPlanFindings(db, "prj_1", "sep_1")).toEqual([]);
    const saved = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "sep_1"))
      .all();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      durationSec: 7,
      videoDesc: { dialogue: [{ line: dialogueText }] },
    });
    expect(
      db
        .select()
        .from(episodeProductionWorkspaces)
        .all()
        .find((row) => row.kind === "storyboard_table")?.content,
    ).toContain("7s");
    // 同一实际worker再次处理已有坏分镜，ID必须穿过工具schema进入就地写入。
    const originalId = saved[0]!.id;
    db.update(storyboards)
      .set({ durationSec: 3, imagePath: "media/keep.png" })
      .where(eq(storyboards.id, originalId))
      .run();
    scripted.rounds = 0;
    scripted.repairId = originalId;
    scripted.inspect = (input, round) => {
      if (round !== 2) return;
      expect(JSON.stringify(input)).toContain("dialogue_overflow");
      expect(
        db.select().from(storyboards).where(eq(storyboards.id, originalId)).get()?.durationSec,
      ).toBe(3);
    };
    const repair = enqueueCreativeDocumentGeneration(db, taskCenter, "prj_1", {
      target: "storyboard_table",
      episodeId: "sep_1",
      mode: "repair",
    });
    const repaired = await vi.waitFor(
      () => {
        const current = taskCenter.get(repair.task.id);
        if (!current || current.state === "pending" || current.state === "running")
          throw new Error("repair active");
        return current;
      },
      { timeout: 30000, interval: 100 },
    );
    expect({ state: repaired.state, reason: repaired.failureReason }).toEqual({
      state: "succeeded",
      reason: null,
    });
    expect(collectStoryboardPlanFindings(db, "prj_1", "sep_1")).toEqual([]);
    expect(db.select().from(storyboards).where(eq(storyboards.id, originalId)).get()).toMatchObject(
      { durationSec: 7, imagePath: "media/keep.png" },
    );
    scripted.repairId = "";
    taskCenter.stop();
  }, 65000);
});

// 同一宿主写入 owner 同时服务专用工具和通用写工具；不允许后者绕过检查。
describe("修订失败与通用入口", () => {
  it.each(["write_storyboard_rows", "write_project_state"])(
    "%s 在模型中断前拒绝首稿且不落库",
    async (toolName) => {
      const { db } = serverContext();
      const id = toolName === "write_storyboard_rows" ? "abort" : "budget";
      const projectId = `prj-${id}`;
      const episodeId = `ep-${id}`;
      db.insert(projects)
        .values({
          id: projectId,
          userId: "usr_1",
          name: id,
          episodeDurationSec: 30,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(scriptEpisodes)
        .values({
          id: episodeId,
          projectId,
          episode: 1,
          content: dialogueText,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      const rows = [
        {
          sceneNo: 1,
          order: 0,
          durationSec: 3,
          visualPrompt: "空车站中传来旁白",
          videoDescription: "镜头缓慢推向入口",
          shotSize: "wide",
          cameraMovement: "push_in",
          lighting: "白天",
          cameraPosition: "朝向入口",
          dialogue: [{ speaker: "Narrator", line: dialogueText, kind: "narration" }],
        },
      ];
      let calls = 0;
      const error =
        id === "abort"
          ? new DOMException("cancelled", "AbortError")
          : new LlmExecutionError("budget_exhausted", "test budget");
      const run = runToolLoop({
        system: "Generate and internally revise before saving.",
        messages: [{ role: "user", content: "Generate the episode storyboard" }],
        registry: buildAgentToolRegistry(),
        context: {
          projectId,
          sessionId: id,
          state: stateAccess(projectId),
          enqueueInjection: () => {},
          runSubagent: async () => "",
        },
        policy: { allowed: [toolName] },
        completion: "tool_commit",
        requiredTools: [toolName],
        maxRounds: 4,
        scope: "self-review",
        signal: new AbortController().signal,
        call: async (input) => {
          if (++calls === 2) {
            expect(JSON.stringify(input.messages)).toContain("dialogue_overflow");
            throw error;
          }
          return {
            text: "",
            toolCalls: [
              {
                id: id + calls,
                name: toolName,
                arguments:
                  toolName === "write_storyboard_rows"
                    ? { scriptEpisodeId: episodeId, rows }
                    : {
                        kind: "storyboards",
                        action: "upsert",
                        data: { scriptEpisodeId: episodeId, storyboardSchemaVersion: 1, rows },
                      },
              },
            ],
            usage: { promptTokens: 1, completionTokens: 1 },
          };
        },
      });
      await expect(run).rejects.toBe(error);
      expect(calls).toBe(2);
      expect(
        db.select().from(storyboards).where(eq(storyboards.projectId, projectId)).all(),
      ).toEqual([]);
    },
  );
});
