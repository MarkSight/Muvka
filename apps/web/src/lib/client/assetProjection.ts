/**
 * 资产媒体投影的唯一 owner：资产类型 → 预览媒体（`assetMedia`）、预览画幅
 * （`assetPreviewRatio`）与候选分组（`groupMediaCandidates`）。
 *
 * 为什么收敛：这三件事曾由资产库页与制作页各写一份本地实现，且已经发生行为漂移——
 * 制作页的 `assetMedia`/`assetPreviewRatio` 只认 `clip`，而资产 kind 的权威值域
 * （`@markartland/shared/enums` 的 `AssetType`）里还有 `gameplay_clip`；结果是
 * game_promo 项目的 `gameplay_clip` 资产在制作页被当图片（读
 * `generatedImagePath ?? referenceImagePath`）而不是视频。本模块以更完整、与权威值域
 * 一致的一侧为准：`clip` 与 `gameplay_clip` 都归视频。
 *
 * 接线规则（INV-1 单一 owner，见 docs/rules/architecture-invariants.md）：资产库页与
 * 制作页只 import 本模块消费，禁止再在页面里本地复制这三个函数；新增资产类型只改这里
 * （或 `AssetType` 权威值域），消费方跟随。页面各自的 `Asset` 行类型是各自查询结果的
 * 投影，保持不动，只要能赋给 `AssetMediaRow` 即可。
 *
 * 媒体类型与候选行结构来自组件层类型（type-only import，编译期擦除，不引入运行时依赖）。
 */

import type { MediaCandidate } from "@/components/MediaCandidateStrip";
import type { MediaKind } from "@/components/MediaPreview";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";

/**
 * 三个投影函数消费到的最小行形状：两页真实读到的字段并集，字段全 optional 以兼容
 * 两侧的行（资产库页行多 tags/sheetKind/projectDefaultVisible，制作页行只有 9 个字段）。
 */
export interface AssetMediaRow {
  /** 资产类型，权威值域见 `AssetType`（shared/enums）。 */
  type?: string;
  /** 生成图路径，null/缺省 = 还没生成出图。 */
  generatedImagePath?: string | null;
  /** 参考图路径，null/缺省 = 没用参考图。 */
  referenceImagePath?: string | null;
  /** 结果媒体（视频/音频）路径，图片资产为 null/缺省。 */
  filePath?: string | null;
}

/**
 * 按资产类型挑预览用的媒体：片段类（clip、gameplay_clip）用 `filePath` 当视频，音频用
 * `filePath`，其余优先生成图、退回参考图。
 *
 * `src` 为 null 表示这个资产还没有可显示的媒体，调用方据此禁用放大查看。
 */
export function assetMedia(asset: AssetMediaRow): { kind: MediaKind; src: string | null } {
  if (asset.type === "clip" || asset.type === "gameplay_clip") {
    return { kind: "video", src: asset.filePath ?? null };
  }
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath ?? null };
  return {
    kind: "image",
    src: asset.generatedImagePath ?? asset.referenceImagePath ?? null,
  };
}

/**
 * 预览画幅：片段类（clip、gameplay_clip）跟随项目画幅，其余按资产类型的素材表画幅。
 *
 * 版式表来自 `@markartland/shared/projectOptions` 的 `assetSheetAspectForType`，
 * 资产页与画布视图共用它，改表会同时影响那几处。
 */
export function assetPreviewRatio(
  asset: Pick<AssetMediaRow, "type">,
  projectRatio: string,
): string {
  if (asset.type === "clip" || asset.type === "gameplay_clip") return projectRatio;
  return assetSheetAspectForType(asset.type);
}

/**
 * 候选素材按 `${targetKind}:${targetId}:${mediaKind}` 分组，键与两页查候选的写法一致。
 *
 * 三个字段缺一个的候选直接跳过（历史行可能没有目标信息）；返回值同时喂给资产卡的图片
 * 候选条与派生资产行（后者用 `derived_asset:<id>:<kind>` 取自己的那组）。
 */
export function groupMediaCandidates(candidates: MediaCandidate[]): Map<string, MediaCandidate[]> {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}
