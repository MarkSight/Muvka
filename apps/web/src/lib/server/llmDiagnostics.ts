/**
 * LLM 诊断日志：只落两类事件——超长输出与超时——写成 NDJSON，供事后回看模型到底产出了什么。
 *
 * 数据通道：`llm.ts` 的调用记录（`recordLongLlmOutput` / `recordLlmTimeoutDiagnostic`）→ 本模块 →
 * `MARKARTLAND_LLM_DIAGNOSTIC_LOG` 指定文件，未配置时落到 `.tmp/llm-long-output.ndjson`。
 * 日志是全量的：system、messages、工具定义、已产出的文本都写进去，所以只适合本地排查，不要指向共享盘。
 * 边界：任何写盘失败都吞掉——诊断绝不能打断模型执行。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LlmCallInput, LlmPurpose, LlmResponse } from "@markartland/agent";

/** 超过这个 token 数就留一条诊断；只是排查阈值，不是业务上限。 */
const LONG_OUTPUT_TOKEN_THRESHOLD = 10_000;
const DIAGNOSTIC_LOG =
  process.env.MARKARTLAND_LLM_DIAGNOSTIC_LOG ||
  resolve(process.cwd(), ".tmp", "llm-long-output.ndjson");

interface DiagnosticEvent {
  projectId: string;
  source: string;
  providerId: string;
  modelName: string;
  input: LlmCallInput;
  maxOutputTokens: number;
  receivedText?: string;
  partialText?: string;
  response?: LlmResponse;
  error?: unknown;
}

/** 成功返回里是否已到值得留档的长输出：按 provider 计费 token 或按文本估算，任一超阈值即记。 */
export function shouldRecordLlmDiagnostic(response: LlmResponse): boolean {
  return (
    (response.usage.completionTokens || 0) > LONG_OUTPUT_TOKEN_THRESHOLD ||
    estimateTokens(response.text) > LONG_OUTPUT_TOKEN_THRESHOLD
  );
}

/** 成功路径的长输出留档；没到阈值就什么都不写。 */
export function recordLongLlmOutput(event: DiagnosticEvent): void {
  if (event.response && !shouldRecordLlmDiagnostic(event.response)) return;
  writeDiagnostic("long_output", event);
}

/** 超时留档；超时是唯一带得出部分文本的失败，所以部分产出也一并写进去。 */
export function recordLlmTimeoutDiagnostic(event: DiagnosticEvent): void {
  writeDiagnostic("timeout", event);
}

/**
 * 追加一行诊断 JSON。目录不存在就建；任何失败（权限、磁盘）都吞掉，只在事件里保留错误描述。
 * `output` 取已收到的完整文本，其次取流式累计的部分文本，两者都没有就是空串。
 */
function writeDiagnostic(kind: "long_output" | "timeout", event: DiagnosticEvent): void {
  try {
    const output = event.receivedText ?? event.partialText ?? "";
    mkdirSync(dirname(DIAGNOSTIC_LOG), { recursive: true });
    appendFileSync(
      DIAGNOSTIC_LOG,
      `${JSON.stringify({
        kind,
        timestamp: new Date().toISOString(),
        projectId: event.projectId,
        source: event.source,
        skill: skillFromSource(event.source, event.input.purpose),
        providerId: event.providerId,
        modelName: event.modelName,
        purpose: event.input.purpose ?? "worker_text",
        requestedModel: event.input.model ?? null,
        maxOutputTokens: event.maxOutputTokens,
        system: event.input.system,
        messages: event.input.messages,
        tools: event.input.tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
        output,
        outputChars: output.length,
        estimatedOutputTokens: estimateTokens(output),
        finishReason: event.response?.finishReason ?? null,
        usage: event.response?.usage ?? null,
        error:
          event.error instanceof Error
            ? { name: event.error.name, message: event.error.message }
            : event.error
              ? { message: String(event.error) }
              : null,
      })}\n`,
      "utf8",
    );
  } catch {
    // 诊断绝不能打断模型执行
  }
}

/** 从 `source` 里认出是哪个 skill 的提示词生成任务；认不出就退回 purpose。 */
function skillFromSource(source: string, purpose?: LlmPurpose): string | null {
  const match = source.match(/^task:prompt_generation:(.+)$/);
  if (match) return `prompt_generation:${match[1]}`;
  return purpose ?? null;
}

/** 粗估 token 数：按 4 个字符一个 token 折算，中文会低估——只用于阈值判断。 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
