import type { GenerationLiveStage } from "../generationStreamLive";

export const PLANNING_INPUT_CHARACTERS = 12000;
export const PLANNING_OUTPUT_CHARACTERS = 4000;
export const SKELETON_READ_CHARACTERS = 4000;
export const EPISODES_PER_STAGE = 5;

export interface SkeletonReference {
  key: string;
  offset: number;
  limit: number;
}

export interface SkeletonGenerationStage {
  key: string;
  kind: GenerationLiveStage["kind"];
  source?: string;
  sourceRange?: { index: number; offset: number; limit: number };
  episodes?: number[];
  refs?: SkeletonReference[];
  children?: string[];
  pageSize?: number;
  auxiliary?: boolean;
}

/** 清单仅保存读取位置；原文和详细分析仍由原始 owner 保存。 */
export function planningStages(
  prefix: "plan" | "overview",
  inputs: { key: string; content: string }[],
): { stages: SkeletonGenerationStage[]; root: string } {
  const stages: SkeletonGenerationStage[] = [];
  let keys: string[] = [];
  for (const input of inputs) {
    const length = Array.from(input.content).length;
    for (let offset = 0; offset < length; offset += PLANNING_INPUT_CHARACTERS) {
      const key = `${prefix}:notes:${keys.length}`;
      keys.push(key);
      stages.push({
        key,
        kind: `${prefix}_notes`,
        auxiliary: true,
        refs: [
          { key: input.key, offset, limit: Math.min(PLANNING_INPUT_CHARACTERS, length - offset) },
        ],
      });
    }
  }
  let level = 0;
  while (keys.length > 1) {
    const next: string[] = [];
    for (let index = 0; index < keys.length; index += 2) {
      if (index + 1 === keys.length) {
        const key = keys[index];
        if (key) next.push(key);
        continue;
      }
      const key = `${prefix}:merge:${level}:${index / 2}`;
      next.push(key);
      stages.push({
        key,
        kind: `${prefix}_merge`,
        auxiliary: true,
        refs: keys
          .slice(index, index + 2)
          .map((key) => ({ key, offset: 0, limit: PLANNING_OUTPUT_CHARACTERS })),
      });
    }
    keys = next;
    level++;
  }
  if (!keys[0]) throw new Error("skeleton_planning_input_missing");
  return { stages, root: keys[0] };
}

/** 超限时先缩小当前材料，子成果落库后才组装父成果。 */
export function splitStage(stage: SkeletonGenerationStage): SkeletonGenerationStage[] | null {
  if (stage.source && Array.from(stage.source).length > 1) {
    const chars = Array.from(stage.source);
    const midpoint = Math.ceil(chars.length / 2);
    return [chars.slice(0, midpoint).join(""), chars.slice(midpoint).join("")].map(
      (source, index) => ({
        ...stage,
        key: `${stage.key}/${index}`,
        source,
        auxiliary: true,
        sourceRange: stage.sourceRange
          ? {
              index: stage.sourceRange.index,
              offset: stage.sourceRange.offset + (index ? midpoint : 0),
              limit: Array.from(source).length,
            }
          : undefined,
      }),
    );
  }
  if (stage.episodes && stage.episodes.length > 1) {
    const midpoint = Math.ceil(stage.episodes.length / 2);
    return [stage.episodes.slice(0, midpoint), stage.episodes.slice(midpoint)].map(
      (episodes, index) => ({ ...stage, key: `${stage.key}/${index}`, episodes, auxiliary: true }),
    );
  }
  const refs = stage.refs ?? [];
  const first = refs[0];
  if (first && (refs.length > 1 || refs.some((ref) => ref.limit > 1))) {
    const halves =
      refs.length > 1
        ? [refs.slice(0, 1), refs.slice(1)]
        : [
            [{ ...first, limit: Math.ceil(first.limit / 2) }],
            [
              {
                ...first,
                offset: first.offset + Math.ceil(first.limit / 2),
                limit: Math.floor(first.limit / 2),
              },
            ],
          ];
    return halves.map((refs, index) => ({
      key: `${stage.key}/${index}`,
      kind: "plan_notes",
      refs,
      auxiliary: true,
    }));
  }
  return null;
}
