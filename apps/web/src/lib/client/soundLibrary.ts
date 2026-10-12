/**
 * 项目音效库的客户端读模型：列表查询、条目显示名、类别 / 配乐情绪桶显示名与场景键。
 *
 * 数据通道：`GET /api/projects/:id/sound-library`（条目含试听路径、内置配方安装状态、项目级素材选择）→ 本模块 →
 * 素材库页与制作页音轨面板。写操作经 `serverActions.submitAction`，成功后失效这里的查询键。
 * 作用域（§11A U-S1）：素材库按项目独立，没有跨项目共享。
 * 场景键：`scene_bed` 选择的 `targetKey` 是分镜场景文本归一后的结果（去首尾空白、连续空白折成一个空格），
 * 与 `ambientPlan` 的 `sceneKey` 口径一致；同义场景合并（主稿 D-321）落地前，写法不同的场景视为不同场景。
 */
import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { dictLookup } from "@/lib/i18n/lookup";
import type {
  ProjectSoundChoiceTarget,
  SoundLibraryLayer,
  SoundLibrarySource,
  SoundLicense,
} from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";

export interface SoundEntryView {
  id: string;
  projectId: string;
  mediaVersionId: string;
  layer: SoundLibraryLayer;
  category: string;
  tags: string[];
  /** 上传时的显示名；内置条目为空串，改用 `titleKey`。 */
  title: string;
  titleKey: string | null;
  durationMs: number | null;
  loopable: boolean;
  source: SoundLibrarySource;
  recipeId: string | null;
  recipeVersion: number | null;
  license: SoundLicense;
  qaState: "passed" | "failed";
  listeningReview: "unreviewed" | "approved" | "rejected";
  state: "active" | "retired";
  createdAt: number;
  /** 试听用的 Data Root 相对引用；媒体版本缺失时为 null。 */
  mediaPath: string | null;
}

export interface SoundRecipeStatus {
  id: string;
  version: number;
  layer: SoundLibraryLayer;
  category: string;
  titleKey: string;
  durationMs: number;
  loopable: boolean;
  installed: boolean;
  entryId: string | null;
}

export interface SoundChoiceView {
  id: string;
  projectId: string;
  targetKind: ProjectSoundChoiceTarget;
  targetKey: string;
  category: string;
  entryId: string | null;
  disabled: boolean;
  updatedAt: number;
}

export interface SoundLibraryData {
  entries: SoundEntryView[];
  recipes: SoundRecipeStatus[];
  choices: SoundChoiceView[];
}

export const soundLibraryQueryKey = (projectId: string) => ["sound-library", projectId] as const;

export function useSoundLibrary(projectId: string) {
  return useQuery({
    queryKey: soundLibraryQueryKey(projectId),
    queryFn: () => api<SoundLibraryData>(`/api/projects/${projectId}/sound-library?state=active`),
  });
}

/** 条目显示名：内置条目走字典 `titleKey`，上传条目用自己的标题，都没有时退回类别名。 */
export function soundEntryTitle(entry: SoundEntryView, t: Dict): string {
  return (
    (entry.titleKey ? dictLookup(t, entry.titleKey) : null) ??
    (entry.title.trim() || soundCategoryLabel(entry.category, t))
  );
}

/** 类别显示名：音效 / 环境声类别走 `soundCategory_*`，配乐情绪桶走 `soundMusicBucket_*`；认不出的原样返回。 */
export function soundCategoryLabel(category: string, t: Dict): string {
  return (
    dictLookup(t, `soundCategory_${category}`) ??
    dictLookup(t, `soundMusicBucket_${category}`) ??
    category
  );
}

/** 场景文本 → 场景键（见文件头）。 */
export function sceneKeyOf(scene: string): string {
  return scene.trim().replace(/\s+/g, " ");
}

/** 毫秒时长的短文本，如 `24.0 s`；缺失返回 `—`。 */
export function formatSoundDuration(durationMs: number | null): string {
  if (durationMs === null) return "—";
  return `${(durationMs / 1000).toFixed(1)} s`;
}
