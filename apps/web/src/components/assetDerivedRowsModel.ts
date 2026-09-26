/**
 * 衍生资产的行模型：把一行业务数据映射成预览条目与提示词文本。纯函数，无请求、无 React。
 *
 * 边界：取数、缓存与渲染归 `AssetDerivedRows` 与页面；这里只做字段投影，空值一律映射为 null 或空串，
 * 由调用方决定降级（例如 null 表示不可预览，别打开空灯箱）。
 */

import type { MediaCandidate } from "./MediaCandidateStrip";

/** 一行衍生资产，字段与服务端 `derivedAssets` 的读取形状对齐。 */
export interface DerivedAssetRow {
  id: string;
  /** 模板种类（`pose`、`expression_grid`、`costume_prop_sheet` 等），同时用于状态标签显示。 */
  kind: string;
  name: string;
  prompt: string;
  /** 使用场景说明，展示在提示词上方，可为空串。 */
  usageScenario: string;
  /** 任务状态枚举，未知值由 UI 回退处理。 */
  generationState: string;
  /** `null` 表示还没有生成图，此时该行不提供预览入口。 */
  generatedImagePath: string | null;
  tags?: string[];
}

/** 打开灯箱所需的预览条目；`src` 是已授权可直接使用的站点 URL。 */
export interface DerivedAssetPreviewItem {
  kind: "image";
  src: string;
  ratio: string;
  title: string;
  prompt: string;
}

/** 把使用场景与提示词拼成一段文本：两个空行分隔，空字段被丢掉，不留空段落。 */
export function derivedAssetPromptText(derived: Pick<DerivedAssetRow, "usageScenario" | "prompt">) {
  return [derived.usageScenario, derived.prompt].filter(Boolean).join("\n\n");
}

/** 由衍生资产行构造预览条目；没有生成图时返回 null，表示这一行不可预览。 */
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

/** 由候选构造预览条目；候选没有文件时返回 null（尚未产出可看的结果）。标题与提示词沿用所属衍生行。 */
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
