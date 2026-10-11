import { LlmExecutionError } from "@markartland/agent";
import type { LlmCallInput, LlmResponse, LlmStreamHandlers } from "@markartland/agent";
import {
  chapterEvents,
  chapters,
  eq,
  novels,
  projects,
  providerConfigs,
  scriptWorkspaces,
  users,
} from "@markartland/db";
import { describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.MARKARTLAND_DATA_DIR = mkdtempSync(join(tmpdir(), "markartland-skeleton-resume-"));
});

const script = vi.hoisted(() => ({
  calls: [] as string[],
  failAt: "source:1",
  frozen: [] as string[],
  live: [] as { preview?: string; reasoning?: string; persisted?: string }[],
}));
vi.mock("./llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm")>();
  return {
    ...actual,
    buildRecordingLlmClient: () => ({
      async stream(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse> {
        const response = await this.call(input);
        const call = response.toolCalls[0];
        if (input.purpose === "isolated_skill" && call) {
          handlers.onReasoningDelta?.("正在核对完整原文的因果与伏笔。");
          handlers.onToolInputStart?.({ id: call.id, name: call.name });
          const json = JSON.stringify(call.arguments);
          for (let offset = 0; offset < json.length; offset += 7)
            handlers.onToolInputDelta?.({ id: call.id, delta: json.slice(offset, offset + 7) });
          if (JSON.stringify(input.messages).includes("阶段 source:0")) {
            const snapshot = generationStream.get("p", "skeleton:p");
            script.live.push({
              preview: snapshot?.live?.preview,
              reasoning: snapshot?.live?.reasoning,
              persisted: serverContext()
                .db.select()
                .from(scriptWorkspaces)
                .where(eq(scriptWorkspaces.projectId, "p"))
                .get()?.content,
            });
          }
        }
        return response;
      },
      call: async (input: LlmCallInput) => {
        if (input.purpose !== "isolated_skill") {
          const rejected = input.messages.find(
            (message) =>
              typeof message.content === "string" &&
              message.content.includes("Explicit skill invocation rejected"),
          );
          if (rejected) throw new Error(String(rejected.content));
          script.frozen.push(input.system);
          return {
            text: "当前段已保存。",
            toolCalls: [],
            usage: { promptTokens: 1, completionTokens: 1 },
          };
        }
        const text = JSON.stringify(input.messages);
        const key = text.match(/阶段 ([a-z_]+(?::[a-z0-9]+)*)/)?.[1];
        if (!key) throw new Error("stage instructions missing from real session");
        script.calls.push(key);
        // 2026-10-10 起普通失败在段级自动重试；用预算耗尽表达「本次运行终止」。
        if (key === script.failAt)
          throw new LlmExecutionError("budget_exhausted", "fixture_model_timeout");
        const data: Record<string, unknown> = { kind: "skeleton", content: `完整成果 ${key}` };
        if (key.startsWith("plan:assign:"))
          data.structured = {
            episodeSources: [
              { episode: 1, chapterIds: ["c0"] },
              { episode: 2, chapterIds: ["c1"] },
            ],
          };
        if (key.startsWith("episodes:"))
          data.structured = {
            episodes: [
              { episode: 1, content: "### 集1\n完整冲突、因果与钩子" },
              { episode: 2, content: "### 集2\n完整伏笔、收束与钩子" },
            ],
          };
        return {
          text: "",
          toolCalls: [
            {
              id: `write-${key}`,
              name: "write_project_state",
              arguments: { kind: "script_workspace", action: "upsert", data },
            },
          ],
          usage: { promptTokens: 1, completionTokens: 1 },
        };
      },
    }),
  };
});

import { stateAccess } from "./agent";
import { serverContext } from "./context";
import { enqueueCreativeDocumentGeneration } from "./creativeDocumentTasks";
import { generationStream } from "./generationStream";
import { skillSource } from "./skills";

// 真 worker、真隔离 Skill、真工具注册表和文档 owner；模型脚本只替代 provider，不消耗配额。
describe("regression: 骨架分段恢复的后台 Skill 全链路（2026-10-07）", () => {
  it("失败任务保留第一段，新任务跳过检查点并经真实工具完成，冻结提示词保持一致", async () => {
    const { db, taskCenter } = serverContext();
    const loaded = skillSource().find("story-skeleton");
    expect({
      enabled: loaded?.enabled,
      execution: loaded?.execution,
      userInvocable: loaded?.userInvocable,
    }).toMatchObject({ enabled: true, execution: "subagent" });
    db.insert(users).values({ id: "u", name: "User", passwordHash: "h", createdAt: 1 }).run();
    db.insert(projects)
      .values({
        id: "p",
        userId: "u",
        name: "Integration",
        episodeCount: 2,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "text",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1", apiKey: "test" },
        enabledModels: ["custom"],
      })
      .run();
    db.insert(novels).values({ id: "n", projectId: "p", title: "Original", createdAt: 1 }).run();
    for (const index of [0, 1]) {
      db.insert(chapters)
        .values({
          id: `c${index}`,
          projectId: "p",
          novelId: "n",
          index,
          title: `Chapter ${index}`,
          content: `完整原文 ${index}`,
          wordCount: 5,
        })
        .run();
      db.insert(chapterEvents)
        .values({
          id: `e${index}`,
          projectId: "p",
          chapterId: `c${index}`,
          chapterTitle: `Chapter ${index}`,
          coreEvent: `完整事件 ${index}`,
          order: 0,
        })
        .run();
    }
    const wait = (id: string) =>
      vi.waitFor(
        () => {
          const row = taskCenter.get(id);
          if (!row || row.state === "pending" || row.state === "running")
            throw new Error("task active");
          return row;
        },
        { timeout: 30000, interval: 100 },
      );
    const first = enqueueCreativeDocumentGeneration(db, taskCenter, "p", { target: "skeleton" });
    const firstDone = await wait(first.task.id);
    expect(firstDone.failureReason).toContain("fixture_model_timeout");
    expect(script.calls).toEqual(["source:0", "source:1"]);
    expect(script.live).toEqual([
      {
        preview: "完整成果 source:0",
        reasoning: "正在核对完整原文的因果与伏笔。",
        persisted: undefined,
      },
    ]);
    expect(
      db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.projectId, "p")).get()?.content,
    ).toContain("source:0");
    expect(await stateAccess("p").read("script_workspace", { kind: "strategy" })).toBeUndefined();
    script.failAt = "";
    const start = script.calls.length;
    const second = enqueueCreativeDocumentGeneration(db, taskCenter, "p", { target: "skeleton" });
    const final = await wait(second.task.id);
    expect({ state: final.state, reason: final.failureReason }).toMatchObject({
      state: "succeeded",
    });
    expect(script.calls.slice(start)).toEqual([
      "source:1",
      "plan:notes:0",
      "plan:notes:1",
      "plan:merge:0:0",
      "plan:structure",
      "plan:assign:1",
      "episodes:1",
      "overview:notes:0",
      "overview",
    ]);
    const complete = db
      .select()
      .from(scriptWorkspaces)
      .where(eq(scriptWorkspaces.projectId, "p"))
      .get();
    expect(complete?.structured.skeletonGeneration).toMatchObject({ completed: true });
    expect(complete?.content).toContain("### 集1");
    expect(complete?.content).toContain("### 集2");
    expect(await stateAccess("p").read("script_workspace", { kind: "strategy" })).toMatchObject({
      value: null,
      note: expect.stringContaining("skeleton"),
    });
    expect(new Set(script.frozen).size).toBe(1);
  }, 40000);
});
