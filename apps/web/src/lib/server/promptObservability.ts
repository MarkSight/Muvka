export type VideoReferenceRole = "first_frame" | "last_frame" | "identity_ref";

export interface VideoGenerationInputSummary {
  styleFragmentPresent: boolean;
  styleFragmentLength: number;
  identityLockPresent: boolean;
  referenceCount: number;
  referenceRoles: VideoReferenceRole[];
  workflowCapacity: number | null;
  singleImageFallback: boolean;
  budgetTrimmed: boolean;
  degradedFeatureCard: boolean;
}

export interface VideoGenerationInputSummarySource {
  prompt: string;
  styleFragment?: string | null;
  identityLockPresent?: boolean;
  referenceRoles: readonly VideoReferenceRole[];
  workflowCapacity?: number | null;
}

function readPromptSection(prompt: string, heading: string): string {
  const lines = prompt.replace(/\r\n?/gu, "\n").split("\n");
  const headingIndex = lines.findIndex((line) => line.trim() === heading);
  if (headingIndex < 0) return "";
  const section: string[] = [];
  for (const line of lines.slice(headingIndex + 1)) {
    if (!line.trim()) break;
    section.push(line);
  }
  return section.join("\n").trim();
}

function readPromptLineValue(prompt: string, label: string): string {
  const line = prompt
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .find((candidate) => candidate.trimStart().startsWith(label));
  return line?.trimStart().slice(label.length).trim() ?? "";
}

/** Pure, content-free diagnostic summary; raw prompts and local paths are never returned. */
export function summarizeVideoGenerationInput(
  input: VideoGenerationInputSummarySource,
): VideoGenerationInputSummary {
  const renderedStyleSection = readPromptSection(input.prompt, "IDENTITY AND STYLE");
  const assembledStyleSection = [
    readPromptLineValue(input.prompt, "世界观视觉锚点："),
    readPromptLineValue(input.prompt, "叙事风格包："),
  ]
    .filter(Boolean)
    .join("\n");
  const styleSection = input.styleFragment?.trim() || renderedStyleSection || assembledStyleSection;
  const workflowCapacity = input.workflowCapacity ?? null;
  return {
    styleFragmentPresent: styleSection.length > 0,
    styleFragmentLength: styleSection.length,
    identityLockPresent:
      input.identityLockPresent === true ||
      input.prompt.includes("角色身份描述锁：") ||
      input.prompt.includes("identity_lock:true"),
    referenceCount: input.referenceRoles.length,
    referenceRoles: [...input.referenceRoles],
    workflowCapacity,
    singleImageFallback: workflowCapacity === 1 && input.referenceRoles.length > 1,
    budgetTrimmed: input.prompt.includes("prompt_budget_trimmed:true"),
    degradedFeatureCard:
      input.prompt.includes("feature_card_degraded:true") ||
      input.prompt.includes('source:"text_fallback"') ||
      input.prompt.includes("card_missing:true"),
  };
}
