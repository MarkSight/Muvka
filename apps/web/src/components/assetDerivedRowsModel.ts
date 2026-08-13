import type { MediaCandidate } from "./MediaCandidateStrip";

export interface DerivedAssetRow {
  id: string;
  kind: string;
  name: string;
  prompt: string;
  usageScenario: string;
  generationState: string;
  generatedImagePath: string | null;
  tags?: string[];
}

export interface DerivedAssetPreviewItem {
  kind: "image";
  src: string;
  ratio: string;
  title: string;
  prompt: string;
}

export function derivedAssetPromptText(derived: Pick<DerivedAssetRow, "usageScenario" | "prompt">) {
  return [derived.usageScenario, derived.prompt].filter(Boolean).join("\n\n");
}

export function derivedAssetPreviewItem(
  derived: DerivedAssetRow,
  ratio: string,
): DerivedAssetPreviewItem | null {
  if (!derived.generatedImagePath) return null;
  return {
    kind: "image",
    src: derived.generatedImagePath,
    ratio,
    title: derived.name,
    prompt: derivedAssetPromptText(derived),
  };
}

export function derivedCandidatePreviewItem(
  candidate: Pick<MediaCandidate, "filePath">,
  derived: DerivedAssetRow,
  ratio: string,
): DerivedAssetPreviewItem | null {
  if (!candidate.filePath) return null;
  return {
    kind: "image",
    src: candidate.filePath,
    ratio,
    title: derived.name,
    prompt: derivedAssetPromptText(derived),
  };
}
