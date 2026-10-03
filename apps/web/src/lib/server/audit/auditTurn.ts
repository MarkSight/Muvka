/**
 * 把一次对话回合的实时 `SessionEvent` 流桥接进审计 owner。
 *
 * 数据通道：agent 会话 → `session.emit()` → 本模块 listener（SSE writer 订阅同一入口）→ `AuditOwner`。
 * 这里抓到的就是回合真实产出的内容：增量文本、工具调用、完整（不截断）工具结果、usage、状态变化、
 * 技能启动、用户提问。
 *
 * 事件顺序：`trace_open` 由调用方开 trace 时先写；本 listener 只在回合进行中按事件到达顺序追加；
 * 结束前调用方必须调 {@link finalizeStreamedText}，再 `closeTrace` 写 `trace_close`——成功与失败两条路径都要走，
 * 否则截断/中止回合里已产出的文本不会落库。
 *
 * 幂等：`finalizeStreamedText` 在每个回合只由调用方调用一次；重复调用会多写一条 `assistant_text`。
 * 每个处理分支自带 try/catch——`session.emit()` 不隔离订阅者异常，这里抛错会中断整个回合。
 */
import type { ProjectStateAccess } from "@markartland/agent";
import type { SessionEvent } from "@markartland/agent";
import type { AuditOwner, AuditTraceHandle } from "./auditOwner";

/**
 * 造一个回合级监听器：`listener` 订阅 SessionEvent，`finalizeStreamedText` 在回合收尾时冲刷累积的流式文本。
 *
 * 流式文本只在 `assistant_delta` 路径累积（`sawDelta` 置位）；非流式的 `assistant_text` 事件在
 * 没有 delta 时直接记录，避免同一段文本记两遍。`reasoning_delta` 刻意不逐条记，回合里通过 model_call 汇总。
 */
export function createAuditTurnListener(
  audit: AuditOwner,
  trace: AuditTraceHandle,
): { listener: (event: SessionEvent) => void; finalizeStreamedText: () => void } {
  let streamed = "";
  let sawDelta = false;

  const listener = (event: SessionEvent): void => {
    try {
      switch (event.type) {
        case "assistant_delta":
          streamed += event.text;
          sawDelta = true;
          break;
        case "assistant_text":
          // 非流式回退路径：直接记录最终文本
          if (!sawDelta) audit.event("assistant_text", { text: event.text }, { trace });
          break;
        case "reasoning_delta":
          // 推理增量已由 model_call 轮次整体覆盖；这里不逐条记，保持事件日志可读
          break;
        case "skill_started":
          audit.event("skill_started", { skillName: event.skillName }, { trace });
          break;
        case "workflow_route":
          audit.event(
            "workflow_route",
            {
              stage: event.route.stage,
              surface: event.route.surface,
              role: event.route.role,
              completion: event.route.completionContract,
              missingPrerequisites: event.route.missingPrerequisites,
              evidence: event.route.evidence,
            },
            { trace },
          );
          break;
        case "flow_guard":
          audit.event(
            `guard_${event.action}`,
            {
              matchedRules: event.matchedRules,
              code: event.code ?? null,
              reasons: event.reasons ?? [],
            },
            { trace },
          );
          break;
        case "tool_call":
          audit.event(
            "tool_call",
            { callId: event.call.id, name: event.call.name, arguments: event.call.arguments },
            { trace },
          );
          break;
        case "tool_result":
          // 完整未截断的结果——区别于 transcript 里按展示需要截断的副本
          audit.event("tool_result", { callId: event.callId, result: event.result }, { trace });
          break;
        case "state_changed":
          audit.event("state_changed", { changes: event.changes }, { trace });
          break;
        case "user_question":
          audit.event("user_question", { question: event.question }, { trace });
          break;
        case "usage":
          audit.event("usage", { usage: event.usage }, { trace });
          break;
        default:
          break;
      }
    } catch {
      // 观察者隔离——绝不打断回合
    }
  };

  const finalizeStreamedText = (): void => {
    try {
      if (sawDelta && streamed.length > 0) {
        audit.event("assistant_text", { text: streamed, streamed: true }, { trace });
      }
    } catch {
      // 观察者隔离
    }
  };

  return { listener, finalizeStreamedText };
}

/** 读结果预览的字符上限（不是字节）；超出部分不落库，只置 `previewTruncated` 标记。 */
const READ_PREVIEW_LIMIT = 4000;

/**
 * 包一层 {@link ProjectStateAccess}：agent 的每次读/写都记进当前 trace（「读了哪些系统状态」「结构长什么样」）。
 * 读只记 kind/query + 大小 + 有界预览（上限 {@link READ_PREVIEW_LIMIT} 字符），写记完整结果。
 * 审计尽力而为：不修改 agent 拿到的值，也不抛错。
 */
export function auditedStateAccess(
  audit: AuditOwner,
  state: ProjectStateAccess,
): ProjectStateAccess {
  return {
    ...state,
    async read(kind, query) {
      const result = await state.read(kind, query);
      try {
        const text = typeof result === "string" ? result : JSON.stringify(result);
        const size = text ? text.length : 0;
        audit.event("state_read", {
          kind,
          query: query ?? {},
          resultSize: size,
          resultPreview:
            size > READ_PREVIEW_LIMIT ? `${text.slice(0, READ_PREVIEW_LIMIT)}…` : (text ?? null),
          previewTruncated: size > READ_PREVIEW_LIMIT,
        });
      } catch {
        // 观察者隔离
      }
      return result;
    },
    async write(kind, data, action, options) {
      const result = await state.write(kind, data, action, options);
      try {
        audit.event("state_write", { kind, action: action ?? null, result });
      } catch {
        // 观察者隔离
      }
      return result;
    },
  };
}
