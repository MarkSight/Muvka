import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { LlmCallInput, LlmPurpose, LlmResponse } from "@markartland/agent";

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

export function shouldRecordLlmDiagnostic(response: LlmResponse): boolean {
  return (
    (response.usage.completionTokens || 0) > LONG_OUTPUT_TOKEN_THRESHOLD ||
    estimateTokens(response.text) > LONG_OUTPUT_TOKEN_THRESHOLD
  );
}

export function recordLongLlmOutput(event: DiagnosticEvent): void {
  if (event.response && !shouldRecordLlmDiagnostic(event.response)) return;
  writeDiagnostic("long_output", event);
}

export function recordLlmTimeoutDiagnostic(event: DiagnosticEvent): void {
  writeDiagnostic("timeout", event);
}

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
    // Diagnostics must never interrupt model execution.
  }
}

function skillFromSource(source: string, purpose?: LlmPurpose): string | null {
  const match = source.match(/^task:prompt_generation:(.+)$/);
  if (match) return `prompt_generation:${match[1]}`;
  return purpose ?? null;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
