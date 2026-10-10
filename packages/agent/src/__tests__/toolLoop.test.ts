/**
 * `runToolLoop` 的必需工具完成条件：缺写入工具时的整体重跑（F-121）。
 *
 * 守护的契约：
 *   1. 两次提醒后仍缺必需工具、且本次循环没有任何必需工具成功写入时，清空本轮对话从头重跑一次；
 *   2. 重跑每个循环最多一次，仍失败按原错误抛出；
 *   3. 已有必需工具成功写入（部分写入）后不重跑，避免重复写库。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LlmExecutionError } from "../llmExecution.js";
import { runToolLoop } from "../toolLoop.js";
import { ToolRegistry } from "../toolRegistry.js";
import type { AgentMessage, LlmCallInput, LlmResponse, ToolContext } from "../types.js";

const noUsage = { promptTokens: 0, completionTokens: 0 };
const textOnly = (text = "no tools"): LlmResponse => ({ text, toolCalls: [], usage: noUsage });
const callTool = (id: string, name: string, args: Record<string, unknown> = {}): LlmResponse => ({
  text: "",
  toolCalls: [{ id, name, arguments: args }],
  usage: noUsage,
});

function makeRegistry(executed: string[]) {
  const registry = new ToolRegistry();
  for (const name of ["write_a", "write_b"]) {
    registry.register({
      name,
      description: name,
      parameters: z.object({}).passthrough(),
      execute: async () => {
        executed.push(name);
        return { ok: true, name };
      },
    });
  }
  return registry;
}

const context = {
  projectId: "p1",
  sessionId: "s1",
  state: {},
  enqueueInjection: () => {},
  runSubagent: async () => "",
} as unknown as ToolContext;

/** 按脚本逐次返回响应，并记录每次调用看到的消息条数。 */
function scripted(script: LlmResponse[]) {
  const seenMessageCounts: number[] = [];
  let index = 0;
  const call = async (input: LlmCallInput): Promise<LlmResponse> => {
    seenMessageCounts.push(input.messages.length);
    const next = script[index++];
    if (!next) throw new Error("script exhausted");
    return next;
  };
  return { call, seenMessageCounts, calls: () => index };
}

const initial: AgentMessage[] = [{ role: "user", content: "go" }];

function run(
  script: LlmResponse[],
  executed: string[],
  extra: { completion?: "tool_commit"; requiredTools?: string[] } = {},
) {
  const llm = scripted(script);
  const promise = runToolLoop({
    system: "S",
    messages: initial,
    registry: makeRegistry(executed),
    context,
    maxRounds: 6,
    scope: "isolated-skill",
    requiredTools: extra.requiredTools ?? ["write_a"],
    completion: extra.completion,
    call: llm.call,
  });
  return { promise, llm };
}

describe("runToolLoop required-tool rerun", () => {
  it("reruns once from a clean conversation when no write happened after the nudges", async () => {
    const executed: string[] = [];
    // 第一遍：三次纯文本（初始 + 两次提醒）；第二遍：直接写入成功。
    const { promise, llm } = run(
      [textOnly(), textOnly(), textOnly(), callTool("c1", "write_a")],
      executed,
      { completion: "tool_commit" },
    );
    const result = await promise;
    expect(executed).toEqual(["write_a"]);
    expect(result.text).toBe("已完成并保存。");
    // 第四次调用从头开始：只看到初始的 1 条消息。
    expect(llm.seenMessageCounts[3]).toBe(1);
    // 返回的历史不含第一遍的失败对话。
    expect(result.messages[0]).toEqual(initial[0]);
    expect(result.messages.filter((m) => m.systemInjected)).toHaveLength(0);
  });

  it("throws the original incomplete error when the rerun also writes nothing", async () => {
    const executed: string[] = [];
    const { promise, llm } = run(
      Array.from({ length: 8 }, () => textOnly()),
      executed,
    );
    await expect(promise).rejects.toMatchObject({
      code: "incomplete",
      message: expect.stringContaining("required_tools_incomplete:isolated-skill:write_a"),
    });
    // 每遍 3 次调用，最多两遍，第三遍不应发生。
    expect(llm.calls()).toBe(6);
    expect(executed).toEqual([]);
  });

  it("does not rerun after a required tool already wrote successfully", async () => {
    const executed: string[] = [];
    // write_a 成功但 write_b 一直缺：已发生写入，不得整体重跑（会重复写库）。
    const { promise, llm } = run(
      [callTool("c1", "write_a"), textOnly(), textOnly(), textOnly(), textOnly()],
      executed,
      { requiredTools: ["write_a", "write_b"] },
    );
    await expect(promise).rejects.toBeInstanceOf(LlmExecutionError);
    expect(executed).toEqual(["write_a"]);
    expect(llm.calls()).toBe(4);
  });

  it("reruns when the round budget is exhausted without any write", async () => {
    const executed: string[] = [];
    // 第一遍 6 轮都在调用非必需工具 write_b（参数各不相同以避开停滞检测），轮次耗尽仍缺 write_a；
    // 第二遍直接成功。
    const firstPass = Array.from({ length: 6 }, (_, i) => callTool(`b${i}`, "write_b", { n: i }));
    const { promise } = run([...firstPass, callTool("c1", "write_a")], executed, {
      completion: "tool_commit",
    });
    // write_b 不是必需工具：不算必需写入，仍应触发重跑。
    const result = await promise;
    expect(executed.filter((n) => n === "write_a")).toEqual(["write_a"]);
    expect(result.text).toBe("已完成并保存。");
  });
});

describe("runToolLoop stall resilience（2026-10-10-生成任务不停止与来源锁定）", () => {
  function stallRun(script: LlmResponse[], executed: string[], maxRounds = 3) {
    const llm = scripted(script);
    const promise = runToolLoop({
      system: "S",
      messages: initial,
      registry: makeRegistry(executed),
      context,
      maxRounds,
      scope: "isolated-skill",
      requiredTools: ["write_a"],
      completion: "tool_commit",
      stallPauseMs: 0,
      call: llm.call,
    });
    return { promise, llm };
  }

  it("重复同样调用时催促并继续，不抛 stalled，也不消耗轮次上限", async () => {
    const executed: string[] = [];
    // 第 2 轮与第 1 轮的（工具名、参数、结果）完全相同：旧实现直接抛 stalled；
    // 新实现注入催促后继续，且停滞轮不消耗 maxRounds（此处 3 轮上限内完成）。
    const { promise, llm } = stallRun(
      [
        callTool("b0", "write_b", { n: 1 }),
        callTool("b1", "write_b", { n: 1 }),
        callTool("c1", "write_a"),
      ],
      executed,
    );
    const result = await promise;
    expect(result.text).toBe("已完成并保存。");
    expect(executed).toEqual(["write_b", "write_b", "write_a"]);
    expect(llm.calls()).toBe(3);
  });
});
