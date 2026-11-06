"use client";

/**
 * 资产库页的 owner：类型标签、筛选栏、批量生成、资产卡片网格、放大预览、跨项目导入。
 *
 * 数据通道：资产查询（key 由项目 id 与当前剧集过滤拼接）是网格的唯一来源，资产、派生资产、
 * 候选与剧集挂接一次取回，有活动任务时按 `activeOnlyQueryRefetchInterval(4000)` 轮询；剧集、
 * 项目、任务三个查询各查各的，任务查询只在有活动任务时按 1.5s 轮询。写操作全走 mutation：
 * POST `assets/generate`、PATCH 候选选中、三个派生模板端点、PATCH 资产与派生资产的标签。
 * 本页不消费 SSE，进度靠上面的轮询。
 * 状态集合：loading（首次加载铺 `LoadingPanel`）、empty（筛选后为空时给 EmptyState）、
 * error（mutation 失败显示在顶部 `role="alert"` 条里；查询失败交给路由级 `error.tsx`）；
 * 没有 permission_denied 分支。
 * 响应式：网格最小列宽只由 `mediaGridMinColumn(ratio, viewportTier)` 决定——desktop/laptop/tablet
 * 三档读桌面列宽，mobile 读自己的列宽且 16:9、21:9 收成单列；断点来源是
 * `components/home/viewportModel.ts`（768/1024/1440）与 Tailwind 默认 `md`（768，仅用于导入面板）。
 * 动画：`Loader2` 的 `animate-spin` 与 `transition-colors`，都是 HTML 元素上的变换，无常驻动画。
 */

import { AdaptiveMediaRail } from "@/components/AdaptiveMediaRail";
import { MediaLightbox as SharedMediaLightbox } from "@/components/MediaLightbox";

import { AssetCardProcessing } from "@/components/AssetCardProcessing";
import {
  AddViewDialog,
  AssetDerivedRows,
  type DerivedAssetPreviewItem,
  type DerivedTemplateKind,
  type LightingSpec,
  SceneLightingBaseline,
  type ViewAngleSpec,
  parseLightingBaseline,
} from "@/components/AssetDerivedRows";
import { useConfirm } from "@/components/ConfirmDialog";
import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import {
  type MediaKind,
  MediaPreview,
  resolveMediaSrc,
  useProjectRatio,
} from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { assetFailureSuppressedByAdoptedResult } from "@/components/assetCardProcessingAction";
import {
  AssetReferencePanel,
  useAssetReferenceResult,
} from "@/components/assets/AssetReferencePanel";
import { AssetTagPanel } from "@/components/assets/AssetTagPanel";
import { CharacterSheetConfirmation } from "@/components/assets/CharacterSheetConfirmation";
import { CreateAssetDialog } from "@/components/assets/CreateAssetDialog";
import { useViewportTier } from "@/components/home/viewportModel";
import { mediaGridMinColumn, previewAspect } from "@/components/mediaPreviewLayout";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { CharacterVoiceCard } from "@/components/voice/CharacterVoiceCard";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api, requestJson } from "@/lib/api";
import { assetMedia, assetPreviewRatio, groupMediaCandidates } from "@/lib/client/assetProjection";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { projectSummariesQueryOptions } from "@/lib/client/projects";
import {
  addManySelection,
  clearSelection,
  readyIds,
  toggleSelection,
} from "@/lib/client/selection";
import { type TaskLike, isActiveTask, taskButtonState } from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  type TaskSubmissionFailure,
  type TaskSubmissionResponse,
  failureMessage as failureMessageForLocale,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { isActiveGenerationState } from "@muvka/shared/enums";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Plus, X } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type EpisodeAssetLink,
  selectAllUngeneratedDisabledReason,
  selectableUngeneratedIds,
  splitEpisodeAssetIds,
  ungeneratedCountsByType,
} from "./assetDefaultVisibilityModel";

interface Asset {
  id: string;
  /** 资产类型，取值见 `TYPES`。 */
  type: string;
  name: string;
  description: string;
  prompt: string;
  /** 生成状态名，`StateChip` 与 `isActiveGenerationState` 都消费它。 */
  generationState: string;
  /** `null` 表示没失败过；非空时由 `AssetCardProcessing` 展示失败原因。 */
  errorReason: string | null;
  /** 生成图路径，`null` = 还没生成出图。存储路径不是 URL，由 `MediaPreview` 解析。 */
  generatedImagePath: string | null;
  /** 参考图路径，`null` = 这张资产没用参考图。 */
  referenceImagePath: string | null;
  /** 用户确认过的角色设定板图；与当前设定图一致才算已确认（`isCharacterSheetUnconfirmed`）。 */
  sheetConfirmedImagePath: string | null;
  /** 结果媒体（视频/音频）路径，图片资产为 `null`。 */
  filePath: string | null;
  /** 设定图种类；不是套图时为 `null`。 */
  sheetKind: string | null;
  /** 用户标签，筛选栏与标签面板共用。 */
  tags: string[];
  /** 场景光影基准（规范 JSON 文本，仅场景资产可能非空）；由 `SceneLightingBaseline` 编辑。 */
  lightingBaseline?: string | null;
  /** 项目资源库默认可见；与「本集显式挂载」相对，见 `assetDefaultVisibilityModel`。 */
  projectDefaultVisible: boolean;
}

interface DerivedAsset {
  id: string;
  /** 所属 base 资产 id。 */
  baseAssetId: string;
  /** 派生模板种类，决定卡片里渲染哪一行。 */
  kind: string;
  name: string;
  prompt: string;
  /** 用途说明，展示在派生资产行上。 */
  usageScenario: string;
  generationState: string;
  generatedImagePath: string | null;
  tags: string[];
}

interface AssetPreviewItem {
  name: string;
  prompt: string;
  media: { kind: MediaKind; src: string | null };
  ratio: string;
}

/** 资产的放大预览项：媒体、画幅与提示词一起交给共享 lightbox。 */
function assetLightboxPreview(asset: Asset, projectRatio: string): AssetPreviewItem {
  return {
    name: asset.name,
    prompt: asset.prompt,
    media: assetMedia(asset),
    ratio: assetPreviewRatio(asset, projectRatio),
  };
}

/**
 * 候选素材的放大预览项。
 *
 * 候选没有自己的提示词，`prompt` 传空串；`name` 与 `ratio` 由调用方给（资产名或派生资产标题、
 * 该卡片用的画幅），保证图下的说明与卡片上一致。
 */
function candidateLightboxPreview(
  candidate: MediaCandidate,
  name: string,
  kind: MediaKind,
  ratio: string,
): AssetPreviewItem {
  return {
    name,
    prompt: "",
    media: { kind, src: candidate.filePath },
    ratio,
  };
}

/** 把派生资产行给出的预览项换成页面内部的预览结构，字段一一对应。 */
function fromDerivedPreviewItem(item: DerivedAssetPreviewItem): AssetPreviewItem {
  return {
    name: item.title,
    prompt: item.prompt,
    media: { kind: item.kind, src: item.src },
    ratio: item.ratio,
  };
}

/** 卡片网格的最小列宽（px）：§7.4 的比例表对竖幅最低只有 168，读不了卡片里的名称与简介，页面再抬一档。 */
const ASSET_GRID_MIN_PX = 260;

/**
 * 资产类型全集，顺序就是标签条顺序。
 *
 * 后三个（实机片段、卡面、界面截图）只有 `game_promo` 项目才出现，见 `visibleTypes`。
 */
const TYPES = [
  "character",
  "scene",
  "prop",
  "clip",
  "audio",
  "gameplay_clip",
  "card_art",
  "ui_capture",
] as const;
type AssetType = (typeof TYPES)[number];

/**
 * 资产库页：标签条决定 `typeFilter`，筛选栏决定剧集、关键字与标签，网格按剧集分组渲染。
 *
 * 勾选集合与生成按钮的关系：只有「未生成且没有活动任务」的资产能被选中或计入批量生成
 * （`readyIds` 会再过一遍），所以按钮上的计数与 `selected` 大小可能不同。
 */
export default function AssetsPage() {
  const { t } = useI18n();
  // 带当前语言的包装：批量失败走统一诊断码映射；`.map(failureMessage)` 的下标参数不能当字典传。
  const failureMessage = (failure: TaskSubmissionFailure) => failureMessageForLocale(failure, t);
  // 批量生成的失败行：服务端按资产分流并附带资产名，提示里点名失败的是哪一个。
  function failureLine(failure: TaskSubmissionFailure & { name?: string }) {
    const reason = failureMessage(failure);
    return failure.name ? `${failure.name}: ${reason}` : reason;
  }
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const ratio = useProjectRatio(projectId);
  // §7.4：网格最小列宽按集合画幅与视口档位由 `mediaGridMinColumn` 解析（唯一数值 owner），
  // 页面不写死 §7.4 的函数表。这里集合画幅就是项目画幅，因为卡片已经按它预览
  // （`assetPreviewRatio`），符合 §7.3「一个集合一个视口画幅」。
  const viewportTier = useViewportTier();
  const baseGridColumn = mediaGridMinColumn(ratio, viewportTier);
  // 页面在 §7.4 表值之上再抬一档下限；`singleColumn` 原样保留。
  const gridColumn = {
    ...baseGridColumn,
    minPx: Math.max(baseGridColumn.minPx, ASSET_GRID_MIN_PX),
  };
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");
  const [episodeFilter, setEpisodeFilter] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const projectType = project.data?.project.projectType ?? "comic_drama";
  // 标签条按项目类型裁剪：只有 game_promo 才显示实机片段、卡面与界面截图
  const visibleTypes = useMemo(() => {
    if (projectType === "game_promo") {
      return TYPES;
    }
    return TYPES.filter(
      (type) => type !== "gameplay_clip" && type !== "card_art" && type !== "ui_capture",
    );
  }, [projectType]);
  const [preview, setPreview] = useState<AssetPreviewItem | null>(null);
  const [reference, setReference] = useState<{ assetId: string; assetKind: "asset" } | null>(null);
  // 新增视角对话框的目标资产；null = 未打开
  const [addViewFor, setAddViewFor] = useState<Asset | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
  });
  const data = useQuery({
    // key 的第三段是剧集过滤值；未选剧集时带上 projectLibrary=1 取整个项目库
    queryKey: ["assets", projectId, episodeFilter ?? "all"],
    queryFn: () =>
      api<{
        assets: Asset[];
        derivedAssets: DerivedAsset[];
        mediaCandidates: MediaCandidate[];
        links: EpisodeAssetLink[];
      }>(
        episodeFilter
          ? `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeFilter}&projectLibrary=1`
          : `/api/projects/${projectId}/assets`,
      ),
    // 4000ms 轮询只在返回体里还有 pending/queued/running/generating 时生效，都完成就停
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    // 有活动任务时 1.5s 一次，用来及时切换卡片的生成态与按钮状态
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const generate = useMutation({
    // 服务端按 assetIds 逐资产分流建任务；全部不可生成时 409 体也带 `failures`，
    // 所以用 requestJson 读体，别让 api() 把它压成一个不点名的 code。
    mutationFn: async ({
      assetIds,
      confirmed,
    }: {
      assetIds: string[];
      confirmed: boolean;
    }): Promise<TaskSubmissionResponse> => {
      const result = await requestJson<
        TaskSubmissionResponse,
        { error?: string; failures?: TaskSubmissionFailure[] }
      >(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        // `confirmed` 由连贯性确认弹框确认后置真，服务端据此补确认人与理由放行准入。
        json: { assetIds, confirmed },
      });
      if (result.ok) return result.data;
      const { failure } = result;
      if (failure.status === 0) throw new Error("network_unreachable");
      if (failure.status === 409 && failure.body?.failures?.length) {
        return { failures: failure.body.failures };
      }
      throw new Error(failure.body?.error ?? `request_failed_${failure.status}`);
    },
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureLine).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const selectCandidate = useMutation({
    // 选中候选由媒体候选接口落库，返回后只失效资产查询，缓存重建由查询自己负责
    mutationFn: (input: { candidateId: string; assetId: string }) =>
      api(`/api/projects/${projectId}/media-candidates/${input.candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const deriveTemplate = useMutation({
    // 三种派生模板各有一个端点，种类到端点的映射就写在这里，别处不再判断
    mutationFn: async ({
      assetId,
      kind,
    }: {
      assetId: string;
      kind: DerivedTemplateKind;
    }) => {
      const endpoint =
        kind === "pose"
          ? `/api/projects/${projectId}/assets/${assetId}/derive-three-view`
          : kind === "expression_grid"
            ? `/api/projects/${projectId}/assets/${assetId}/derive-expression-grid`
            : `/api/projects/${projectId}/assets/${assetId}/derive-costume-prop-sheet`;
      const result = await api<{ taskSubmission: TaskSubmissionResponse }>(endpoint, {
        method: "POST",
      });
      return result.taskSubmission;
    },
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  /**
   * 提交新增视角：成功返回 null（对话框随即关闭），失败返回一行可读错误（对话框保持打开）。
   * 同视角已有衍生行时服务端复用并只追加候选，所以这里不区分新建与复用。
   */
  async function submitAddView(
    asset: Asset,
    input: { view: ViewAngleSpec; name: string },
  ): Promise<string | null> {
    try {
      const result = await api<{ taskSubmission: TaskSubmissionResponse }>(
        `/api/projects/${projectId}/assets/${asset.id}/derive-view`,
        { json: { view: input.view, name: input.name, model: null } },
      );
      const summary = summarizeTaskSubmission(result.taskSubmission);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
      return null;
    } catch (error) {
      return taskSubmissionErrorMessage(error, t);
    }
  }

  // 场景光影基准：保存 / 清除都走同一个 PUT，`lighting: null` 表示清除；只让提示词变「待更新」，不重生成
  const saveLighting = useMutation({
    mutationFn: ({ assetId, lighting }: { assetId: string; lighting: LightingSpec | null }) =>
      api<{ asset: Asset }>(`/api/projects/${projectId}/assets/${assetId}/lighting-baseline`, {
        method: "PUT",
        json: { lighting },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const updateAssetTags = useMutation({
    mutationFn: ({ assetId, tags }: { assetId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/${assetId}`, { method: "PATCH", json: { tags } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const updateDerivedTags = useMutation({
    mutationFn: ({ derivedId, tags }: { derivedId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedId}`, {
        method: "PATCH",
        json: { tags },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const typeLabels: Record<AssetType, string> = {
    character: t.characters,
    scene: t.scenes,
    prop: t.props,
    clip: t.clips,
    audio: t.audio,
    gameplay_clip: t.gameplayClips,
    card_art: t.cardArt,
    ui_capture: t.uiCaptures,
  };

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const asset of data.data?.assets ?? []) {
      for (const tag of asset.tags ?? []) set.add(tag);
    }
    for (const derived of data.data?.derivedAssets ?? []) {
      for (const tag of derived.tags ?? []) set.add(tag);
    }
    return [...set].sort();
  }, [data.data?.assets, data.data?.derivedAssets]);

  // 标签与关键字筛选后的全部类别资产：跨类别选择与批量生成读它，当前标签页的网格再按类型裁一次。
  const filteredAllTypes = useMemo(() => {
    const pool = data.data?.assets ?? [];
    const tagSet = new Set(tagFilter);
    const kw = keyword.trim().toLowerCase();
    return pool.filter(
      (a) =>
        // 多选标签取交集（资产必须同时具备全部选中标签），对齐设计定案
        // docs/designs/2026-08-12-资产柜与引用反查.md（2026-09-26 审查修正，原为并集）。
        (tagSet.size === 0 || (a.tags ?? []).every((tag) => tagSet.has(tag))) &&
        (kw === "" ||
          a.name.toLowerCase().includes(kw) ||
          a.description.toLowerCase().includes(kw)),
    );
  }, [data.data?.assets, tagFilter, keyword]);
  const filtered = useMemo(
    () => filteredAllTypes.filter((a) => a.type === typeFilter),
    [filteredAllTypes, typeFilter],
  );
  const searchParams = useSearchParams();
  const requestedId = searchParams.get("objectId");
  const requestedKind = searchParams.get("objectKind");
  const appliedTarget = useRef<string | null>(null);
  const scrolledTarget = useRef<string | null>(null);
  // 深链：从画布或任务带 `objectId` 进来时，先把它所属的类型标签切过去，再清掉剧集、关键字与
  // 标签筛选——否则目标资产会被筛掉看不见。同一个目标只应用一次（`appliedTarget` 去重），
  // 之后的用户操作不再被覆盖。派生资产要换成它的 base 资产再找类型。
  useEffect(() => {
    if (!requestedId || !data.data || appliedTarget.current === `${requestedKind}:${requestedId}`)
      return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    const asset = data.data.assets.find((item) => item.id === baseId);
    if (!asset) return;
    appliedTarget.current = `${requestedKind}:${requestedId}`;
    const nextType = TYPES.find((type) => type === asset.type);
    if (nextType) setTypeFilter(nextType);
    setEpisodeFilter("");
    setKeyword("");
    setTagFilter([]);
  }, [requestedId, requestedKind, data.data]);
  // 滚动同样只做一次（`scrolledTarget`）：必须等数据到达、并且类型标签已经切到目标所属类型
  // （上一个副作用的产物）再滚，否则元素还没渲染出来。
  useEffect(() => {
    const target = `${requestedKind}:${requestedId}`;
    if (!requestedId || scrolledTarget.current === target) return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data?.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    if (data.data?.assets.find((asset) => asset.id === baseId)?.type !== typeFilter) return;
    const element = document.getElementById(`asset-${baseId}`);
    if (element) {
      element.scrollIntoView({ block: "nearest" });
      scrolledTarget.current = target;
    }
  }, [requestedId, requestedKind, typeFilter, data.data]);
  const derivedByBase = useMemo(() => {
    const map = new Map<string, DerivedAsset[]>();
    for (const d of data.data?.derivedAssets ?? []) {
      map.set(d.baseAssetId, [...(map.get(d.baseAssetId) ?? []), d]);
    }
    return map;
  }, [data.data?.derivedAssets]);
  const candidatesByTarget = useMemo(
    () => groupMediaCandidates(data.data?.mediaCandidates ?? []),
    [data.data?.mediaCandidates],
  );
  // 活动中的资产图生成任务 id 集合：按任务列表一次 O(tasks) 预计算，逐资产判忙从
  // O(assets×tasks) 的重复扫描降为 O(1) 查表——任务轮询后每次渲染都要给徽标、全选与卡片
  // active 各判一遍忙，不预计算就反复全量扫任务列表。口径与 isEquivalentTaskActive 一致：
  // 活动态（pending/running）+ asset_image_generation + relatedObject 为 asset。
  const activeAssetImageTaskIds = useMemo(() => {
    const ids = new Set<string>();
    for (const task of tasks.data?.tasks ?? []) {
      if (!isActiveTask(task) || task.type !== "asset_image_generation") continue;
      const related = task.relatedObject;
      if (related?.kind === "asset") ids.add(related.id);
    }
    return ids;
  }, [tasks.data?.tasks]);

  /** 按剧集看图：把项目库的并集拆成「本集已用」（显式挂载）与「项目资源库」（默认可见）两段。
   *  没选剧集时只有一段不分区。空段不渲染标题，两段都空时交给下面的 EmptyState。 */
  const gridSections = useMemo(() => {
    if (!episodeFilter) {
      return [{ key: "all", label: null as string | null, assets: filtered }];
    }
    const byId = new Map(filtered.map((asset) => [asset.id, asset]));
    const pick = (ids: string[]) =>
      ids.map((id) => byId.get(id)).filter((asset): asset is Asset => Boolean(asset));
    const groups = splitEpisodeAssetIds(
      data.data?.links ?? [],
      (data.data?.assets ?? []).map((asset) => asset.id),
      (data.data?.derivedAssets ?? []).map((derived) => derived.id),
    );
    const sections: { key: string; label: string | null; assets: Asset[] }[] = [];
    const used = pick(groups.used.assets);
    const library = pick(groups.library.assets);
    if (used.length > 0) sections.push({ key: "used", label: t.usedInEpisode, assets: used });
    if (library.length > 0)
      sections.push({ key: "library", label: t.projectLibrary, assets: library });
    return sections;
  }, [episodeFilter, filtered, data.data?.assets, data.data?.derivedAssets, data.data?.links, t]);

  function toggle(id: string) {
    setSelected((prev) => toggleSelection(prev, id));
  }
  /**
   * 全选所有可见类别里「未生成且没有活动任务」的资产（不止当前标签页），已有任务的不会被选中。
   * 跨类别是有意的：生成完一个类别后用户容易忘了其他标签页还有未生成的（D-044）。
   */
  function selectAllUngenerated() {
    setSelected((prev) =>
      addManySelection(
        prev,
        selectableUngeneratedIds(
          filteredAllTypes,
          (id) => activeAssetImageTaskIds.has(id),
          visibleTypes,
        ),
      ),
    );
  }
  /** 提交批量生成；`readyIds` 再过一遍活动任务，全部被剔掉时直接返回，不发空请求。提交后清空勾选。
   *  勾选可能跨标签页，所以按全部类别的筛选结果算，而不是只看当前标签页。
   *  准入要求连贯性确认时弹一次确认框，确认后带 `confirmed: true` 重提并落确认记忆；用户取消则
   *  保留勾选，方便改选后再提交。 */
  async function generateSelected() {
    const ids = readyIds(
      filteredAllTypes,
      selected,
      (asset) => asset.id,
      (asset) => !activeAssetImageTaskIds.has(asset.id),
    );
    if (ids.length === 0) return;
    await submitWithContinuityConfirmation(
      async (confirmed) => {
        try {
          const response = await generate.mutateAsync({ assetIds: ids, confirmed });
          return summarizeTaskSubmission(response).failures;
        } catch {
          // 非准入类失败（网络、未配模型）已由 mutation 的 onError 写进提示条，没有可确认的失败项。
          return [];
        }
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (episodeId) => void acknowledgeEpisodeContinuity(projectId, episodeId),
    );
    setSelected(clearSelection());
  }
  const isBusyAsset = (assetId: string) => activeAssetImageTaskIds.has(assetId);
  const selectableUngeneratedCount = selectableUngeneratedIds(
    filteredAllTypes,
    isBusyAsset,
    visibleTypes,
  ).length;
  const ungeneratedCounts = ungeneratedCountsByType(filteredAllTypes, isBusyAsset, visibleTypes);
  const selectAllDisabledReason = selectAllUngeneratedDisabledReason(
    filteredAllTypes,
    isBusyAsset,
    visibleTypes,
  );
  const selectAllReasonText =
    selectAllDisabledReason === "all_busy"
      ? t.assetsSelectAllUngeneratedBusy
      : selectAllDisabledReason === "none_ungenerated"
        ? t.assetsSelectAllUngeneratedNone
        : null;
  const selectedReadyCount = [...selected].filter((id) => !activeAssetImageTaskIds.has(id)).length;
  const batchState = taskButtonState({
    label: `${t.generateSelected}${selected.size > 0 ? ` (${selected.size})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: selectedReadyCount === 0,
    active: selected.size > 0 && selectedReadyCount === 0,
    submitting: generate.isPending,
  });

  return (
    <div className="space-y-4">
      <PageToolbar
        title={t.assets}
        className="-mx-3 -mt-3 sm:-mx-6 sm:-mt-6"
        actions={
          <>
            <button
              type="button"
              className={`btn-ghost btn-sm ${showImport ? "bg-chip text-fg-heading" : ""}`}
              onClick={() => setShowImport((prev) => !prev)}
            >
              <Download size={14} />
              {t.importFromProject}
            </button>
            {/* D-032 一视图一 CTA：空态（下方 EmptyState 的 primaryCta）出现时它是唯一 `.btn`，
                工具行的「New asset」降为 secondary；列表非空时恢复为 CTA。 */}
            <button
              type="button"
              className={`btn btn-sm ${!data.isLoading && filtered.length === 0 ? "btn-secondary" : ""}`}
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} />
              {t.newAsset}
            </button>
          </>
        }
      />

      {/* 资产类型分类：分段控件，选中态由 aria-selected 驱动。 */}
      <div className="segmented" role="tablist">
        {visibleTypes.map((type) => (
          <button
            type="button"
            role="tab"
            aria-selected={typeFilter === type}
            key={type}
            className="segmented-option"
            onClick={() => setTypeFilter(type)}
          >
            {typeLabels[type]}
            {(ungeneratedCounts[type] ?? 0) > 0 && (
              // 未生成数量徽标：其他类别还有未生成时不必逐个切标签才发现（D-044）。
              <span
                className="chip ml-1.5 bg-chip text-fg-muted tabular-nums"
                title={`${ungeneratedCounts[type]} ${t.assetsUngeneratedAria}`}
              >
                {ungeneratedCounts[type]}
              </span>
            )}
          </button>
        ))}
      </div>

      {showImport && (
        <ImportRow projectId={projectId} ratio={ratio} onClose={() => setShowImport(false)} />
      )}

      {/* 筛选与批量操作合成一条工具栏：左侧是剧集、关键字、标签，右侧是全选与生成 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="input h-8 w-auto"
            value={episodeFilter ?? ""}
            onChange={(event) => setEpisodeFilter(event.target.value || null)}
            aria-label={t.allEpisodes}
          >
            <option value="">{t.allEpisodes}</option>
            {(episodes.data?.episodes ?? []).map((ep) => (
              <option key={ep.id} value={ep.id}>
                EP{ep.episode} · {ep.name}
              </option>
            ))}
          </select>
          <input
            className="input h-8 w-52"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder={t.searchAssets}
            aria-label={t.searchAssets}
          />
          {availableTags.length > 0 && (
            <AssetTagPanel
              mode="filter"
              tags={availableTags}
              selected={tagFilter}
              onToggle={(tag) =>
                setTagFilter((prev) =>
                  prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
                )
              }
              onClear={() => setTagFilter([])}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={selectableUngeneratedCount === 0}
            title={selectAllReasonText ?? undefined}
            onClick={selectAllUngenerated}
          >
            {t.selectAllUngenerated}
            {selectableUngeneratedCount > 0 ? ` (${selectableUngeneratedCount})` : ""}
          </button>
          {selectAllReasonText && (
            // 禁用原因直接写在按钮旁，不只靠 title（触屏看不到）。
            <span className="text-12 text-fg-subtle">{selectAllReasonText}</span>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={batchState.disabled}
            onClick={() => void generateSelected()}
          >
            {batchState.busy && <Loader2 size={12} className="animate-spin" />}
            {batchState.label}
          </button>
          {selected.size > 0 && (
            <>
              <span className="text-12 text-fg-subtle">
                {selected.size} {t.selectedCount}
              </span>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setSelected(clearSelection())}
              >
                {t.clearSelection}
              </button>
            </>
          )}
        </div>
      </div>

      {operationMessage && (
        <div
          role="alert"
          className="rounded-xl border border-status-danger-border bg-status-danger-soft p-3 text-14 text-status-danger-fg"
        >
          {operationMessage}
        </div>
      )}

      {/* 连贯性确认弹框：`useConfirm` 的 dialog 必须在组件树里渲染一次才会出现。 */}
      {dialog}

      {data.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : (
        <div className="space-y-4">
          {gridSections.map((section) => (
            <div key={section.key} className="space-y-2">
              {section.label && (
                <h2 className="text-14 font-medium text-fg-muted">{section.label}</h2>
              )}
              <div
                className="grid gap-4"
                style={{
                  // §7.4: 最小列宽只有一个 owner —— `mediaGridMinColumn(ratio, tier)`。
                  // 页面不写死表值；`--asset-grid-min` 由该函数按集合比例与视口档位解析，
                  // 16:9 / 21:9 在 mobile 档返回 singleColumn（表值「100%（单列）」）。
                  ["--asset-grid-min" as string]: `${gridColumn.minPx}px`,
                  gridTemplateColumns: gridColumn.singleColumn
                    ? "minmax(0, 1fr)"
                    : "repeat(auto-fill, minmax(var(--asset-grid-min), 1fr))",
                }}
              >
                {section.assets.map((asset) => (
                  <AssetCard
                    key={asset.id}
                    projectId={projectId}
                    asset={asset}
                    ratio={ratio}
                    derived={derivedByBase.get(asset.id) ?? []}
                    assetCandidates={candidatesByTarget.get(`asset:${asset.id}:image`) ?? []}
                    derivedCandidatesById={candidatesByTarget}
                    selected={selected.has(asset.id)}
                    onToggle={() => toggle(asset.id)}
                    onSelectCandidate={(candidateId) =>
                      selectCandidate.mutate({ candidateId, assetId: asset.id })
                    }
                    candidatePending={
                      selectCandidate.isPending && selectCandidate.variables?.assetId === asset.id
                    }
                    onOpenPreview={(item) => setPreview(item ?? assetLightboxPreview(asset, ratio))}
                    active={activeAssetImageTaskIds.has(asset.id)}
                    onDeriveTemplate={(kind) => deriveTemplate.mutate({ assetId: asset.id, kind })}
                    derivePendingKind={
                      deriveTemplate.isPending && deriveTemplate.variables?.assetId === asset.id
                        ? deriveTemplate.variables.kind
                        : null
                    }
                    onAddView={() => setAddViewFor(asset)}
                    lightingPending={
                      saveLighting.isPending && saveLighting.variables?.assetId === asset.id
                    }
                    lightingError={
                      saveLighting.isError && saveLighting.variables?.assetId === asset.id
                        ? taskSubmissionErrorMessage(saveLighting.error, t)
                        : null
                    }
                    onSaveLighting={(lighting) =>
                      saveLighting.mutate({ assetId: asset.id, lighting })
                    }
                    onOpenReference={() => setReference({ assetId: asset.id, assetKind: "asset" })}
                    onUpdateTags={(tags) => updateAssetTags.mutate({ assetId: asset.id, tags })}
                    onUpdateDerivedTags={(derivedId, tags) =>
                      updateDerivedTags.mutate({ derivedId, tags })
                    }
                  />
                ))}
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="col-span-2">
              <EmptyState
                spec={{
                  variant: "template_gallery",
                  iconKey: "plus",
                  titleKey: "workflowEmptyAssetsTitle",
                  bodyKey: "workflowEmptyAssetsBody",
                  primaryCta: {
                    labelKey: "workflowEmptyAssetsCta",
                    onClick: () => setCreateOpen(true),
                  },
                }}
              />
            </div>
          )}
        </div>
      )}

      {preview && (
        <AssetLightbox projectId={projectId} preview={preview} onClose={() => setPreview(null)} />
      )}
      {reference && (
        <AssetReferencePanel
          projectId={projectId}
          assetId={reference.assetId}
          assetKind={reference.assetKind}
          onClose={() => setReference(null)}
        />
      )}
      {addViewFor && (
        <AddViewDialog
          baseName={addViewFor.name}
          onSubmit={(input) => submitAddView(addViewFor, input)}
          onClose={() => setAddViewFor(null)}
        />
      )}
      {createOpen && (
        <CreateAssetDialog
          projectId={projectId}
          defaultType={typeFilter}
          onClose={() => setCreateOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * 放大预览浮层：整张图或视频，下方跟提示词。只把页面内部的预览结构适配成共享 `MediaLightbox`
 * 的 props，媒体展示与失败兜底都归那个组件。
 */
function AssetLightbox({
  projectId,
  preview,
  onClose,
}: { projectId: string; preview: AssetPreviewItem; onClose: () => void }) {
  return (
    <SharedMediaLightbox
      projectId={projectId}
      src={preview.media.src}
      kind={preview.media.kind}
      ratio={preview.ratio}
      title={preview.name}
      prompt={preview.prompt}
      onClose={onClose}
    />
  );
}

/**
 * 跨项目导入面板的源资产过滤：类型支持 `all`，名称匹配先做 trim 与小写化，与其它筛选器同口径。
 */
function filterCrossProjectAssets(
  assets: Asset[],
  typeFilter: AssetType | "all",
  nameFilter: string,
): Asset[] {
  const normalizedName = nameFilter.trim().toLocaleLowerCase();
  return assets.filter(
    (asset) =>
      (typeFilter === "all" || asset.type === typeFilter) &&
      (normalizedName === "" || asset.name.toLocaleLowerCase().includes(normalizedName)),
  );
}

/**
 * 跨项目导入面板：挑源项目、筛源资产、勾选缩略图，然后逐条调 `assets/import` 复用过去。
 *
 * 导入是每条一个 POST（`Promise.all`），没有部分成功的汇总提示；全部成功后才清空勾选并失效
 * 本项目的资产查询。当前项目永远不出现在源项目下拉里（自己导自己没有意义）。
 */
function ImportRow({
  projectId,
  ratio,
  onClose,
}: {
  projectId: string;
  ratio: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [sourceProjectId, setSourceProjectId] = useState("");
  const [importTypeFilter, setImportTypeFilter] = useState<AssetType | "all">("all");
  const [importNameFilter, setImportNameFilter] = useState("");
  const [selectedImportIds, setSelectedImportIds] = useState<Set<string>>(new Set());

  // D-007/D-016：跨项目导入读共享的项目摘要 owner，页面不留一份自己的 projects key，
  // 免得与首页项目架出现两份口径。
  const projects = useQuery(projectSummariesQueryOptions());
  const others = (projects.data?.projects ?? []).filter((p) => p.id !== projectId);

  const sourceAssets = useQuery({
    queryKey: ["assets", sourceProjectId],
    queryFn: () => api<{ assets: Asset[] }>(`/api/projects/${sourceProjectId}/assets`),
    enabled: sourceProjectId !== "",
  });
  const filteredSourceAssets = useMemo(
    () =>
      filterCrossProjectAssets(sourceAssets.data?.assets ?? [], importTypeFilter, importNameFilter),
    [sourceAssets.data?.assets, importTypeFilter, importNameFilter],
  );

  const importMut = useMutation({
    mutationFn: (assetIds: string[]) =>
      Promise.all(
        assetIds.map((assetId) =>
          api(`/api/projects/${projectId}/assets/import`, {
            method: "POST",
            json: { sourceProjectId, sourceAssetId: assetId },
          }),
        ),
      ),
    onSuccess: () => {
      setSelectedImportIds(new Set());
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  function toggleImportAsset(assetId: string) {
    setSelectedImportIds((current) => {
      const next = new Set(current);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }

  function importSelectedAssets() {
    const assetIds = [...selectedImportIds];
    if (sourceProjectId === "" || assetIds.length === 0) return;
    importMut.mutate(assetIds);
  }

  return (
    <section className="panel space-y-3 p-4" aria-label={t.importFromProject}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-14 font-medium text-fg-heading">{t.importFromProject}</h2>
          <p className="text-12 text-fg-subtle">{t.importSelectAssetsHint}</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            className="input min-w-44"
            value={sourceProjectId}
            onChange={(e) => {
              setSourceProjectId(e.target.value);
              setSelectedImportIds(new Set());
              setImportTypeFilter("all");
              setImportNameFilter("");
            }}
            aria-label={t.chooseProject}
          >
            <option value="">{others.length === 0 ? t.noOtherProjects : t.chooseProject}</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {onClose && (
            <button
              type="button"
              className="btn-ghost btn-xs text-fg-muted"
              onClick={onClose}
              aria-label={t.close}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {sourceProjectId !== "" && (
        <>
          <div className="grid gap-2 md:grid-cols-[10rem_minmax(0,1fr)_auto]">
            <select
              className="input"
              value={importTypeFilter}
              onChange={(event) => setImportTypeFilter(event.target.value as AssetType | "all")}
              aria-label={t.importTypeAria}
            >
              <option value="all">{t.importAllTypes}</option>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
            <input
              className="input"
              value={importNameFilter}
              onChange={(event) => setImportNameFilter(event.target.value)}
              placeholder={t.importNameFilterPlaceholder}
              aria-label={t.importNameFilterAria}
            />
            <button
              type="button"
              className="btn"
              disabled={selectedImportIds.size === 0 || importMut.isPending}
              onClick={importSelectedAssets}
            >
              {importMut.isPending ? t.generating : t.importAction}
              {selectedImportIds.size > 0 ? ` (${selectedImportIds.size})` : ""}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {filteredSourceAssets.map((asset) => {
              const media = assetMedia(asset);
              return (
                <label
                  key={asset.id}
                  className={`group cursor-pointer rounded-xl border p-2 transition-colors ${
                    selectedImportIds.has(asset.id)
                      ? "border-accent bg-accent-soft"
                      : "border-line hover:border-line-strong"
                  }`}
                >
                  <div className="relative">
                    <MediaPreview
                      projectId={sourceProjectId}
                      src={media.src}
                      kind={media.kind}
                      ratio={assetPreviewRatio(asset, ratio)}
                      state={asset.generationState}
                      alt={asset.name}
                      frame="card"
                      className="w-full"
                    />
                    <input
                      type="checkbox"
                      className="absolute left-2 top-2"
                      checked={selectedImportIds.has(asset.id)}
                      onChange={() => toggleImportAsset(asset.id)}
                      aria-label={asset.name}
                    />
                  </div>
                  <p className="mt-1 truncate text-12 text-fg">{asset.name}</p>
                  <p className="truncate text-10 text-fg-subtle">{asset.type}</p>
                </label>
              );
            })}
            {filteredSourceAssets.length === 0 && (
              <p className="col-span-full text-12 text-fg-subtle">{t.empty}</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * 单张资产卡片：左列媒体轨、右侧处理面板、标签、图片候选条与派生资产行。
 *
 * 音频资产不渲染左侧媒体轨，改用卡片内的音频播放器；所有写操作都由父级传进来，卡片自己不发请求。
 */
function AssetCard({
  projectId,
  asset,
  ratio: projectRatio,
  derived,
  assetCandidates,
  derivedCandidatesById,
  selected,
  onToggle,
  onSelectCandidate,
  candidatePending,
  onOpenPreview,
  active,
  onDeriveTemplate,
  derivePendingKind,
  onAddView,
  lightingPending,
  lightingError,
  onSaveLighting,
  onOpenReference,
  onUpdateTags,
  onUpdateDerivedTags,
}: {
  projectId: string;
  asset: Asset;
  ratio: string;
  derived: DerivedAsset[];
  assetCandidates: MediaCandidate[];
  derivedCandidatesById: Map<string, MediaCandidate[]>;
  selected: boolean;
  onToggle: () => void;
  onSelectCandidate: (candidateId: string) => void;
  candidatePending: boolean;
  onOpenPreview: (preview?: AssetPreviewItem) => void;
  active: boolean;
  onDeriveTemplate: (kind: DerivedTemplateKind) => void;
  derivePendingKind: string | null;
  onAddView: () => void;
  lightingPending: boolean;
  lightingError: string | null;
  /** 保存场景光影基准；`null` 表示清除。 */
  onSaveLighting: (lighting: LightingSpec | null) => void;
  onOpenReference: () => void;
  onUpdateTags: (tags: string[]) => void;
  onUpdateDerivedTags: (derivedId: string, tags: string[]) => void;
}) {
  const { t } = useI18n();
  const media = assetMedia(asset);
  // 失败但已有采纳结果时按成功呈现，chip 与遮罩不标失败；失败详情只在任务中心呈现。
  const displayState = assetFailureSuppressedByAdoptedResult(asset)
    ? "succeeded"
    : asset.generationState;
  // base 资产与它的派生资产共用资产本体的画幅（派生行不另算比例）
  const ratio = assetPreviewRatio(asset, projectRatio);

  // `active` 由父级的任务表判定，再叠加资产自身的状态：任务刚开始但状态字段还没更新时也算在跑
  const taskActive = active || isActiveGenerationState(asset.generationState);
  const referenceQuery = useAssetReferenceResult(projectId, asset.id, "asset");
  // 参考面板的计数是各剧集分组里的条目总数；查询未命中时按 0 处理，徽标就不显示
  const referenceCount = referenceQuery.data?.found
    ? referenceQuery.data.byEpisode.reduce((n, group) => n + group.items.length, 0)
    : 0;

  return (
    <div
      id={`asset-${asset.id}`}
      // 窄网格列里左右并排会把简介挤成每行几个字：媒体在上、文字在下，横幅画框占满卡宽（D-043）。
      // 卡片末尾的派生菜单向下弹出会越过卡片底边，这里不能加 overflow-hidden（圆角由内部
      // 画框自带的 overflow-hidden 与 rounded-xl 自行裁剪）。
      className="panel result-surface result-structured flex min-w-0 flex-col items-stretch gap-3 rounded-xl p-4"
    >
      {media.kind !== "audio" && (
        <div className={previewAspect(ratio) >= 1 ? "[&>.asset-preview-rail]:!w-full" : ""}>
          <AdaptiveMediaRail
            projectId={projectId}
            src={media.src}
            kind={media.kind}
            ratio={ratio}
            state={displayState}
            alt={asset.name}
            onClick={media.src ? () => onOpenPreview() : undefined}
          />
        </div>
      )}
      <div className="min-w-0 flex-1 space-y-2">
        <AssetCardProcessing
          projectId={projectId}
          asset={asset}
          active={taskActive}
          headerLeading={
            <div className="flex min-w-0 items-center gap-2">
              <input
                type="checkbox"
                className="shrink-0"
                checked={selected}
                onChange={onToggle}
                aria-label={asset.name}
              />
              <h3 className="truncate font-medium text-fg-heading">{asset.name}</h3>
            </div>
          }
          headerMeta={
            <div className="flex items-center gap-1.5">
              <StateChip state={displayState} />
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={onOpenReference}
                aria-label={`${t.assetReferences}: ${asset.name}`}
              >
                {t.assetReferences}
                {referenceCount > 0 && (
                  <span className="chip ml-1 bg-chip text-fg">{referenceCount}</span>
                )}
              </button>
            </div>
          }
        />
        <AssetTagPanel
          mode="edit"
          tags={asset.tags ?? []}
          onAdd={(tag) => onUpdateTags([...(asset.tags ?? []), tag])}
          onRemove={(tag) => onUpdateTags((asset.tags ?? []).filter((x) => x !== tag))}
        />
        {asset.type === "character" && (
          <CharacterSheetConfirmation projectId={projectId} asset={asset} />
        )}
        {media.kind === "image" && assetCandidates.length > 0 && (
          <MediaCandidateStrip
            projectId={projectId}
            candidates={assetCandidates}
            kind="image"
            ratio={ratio}
            onSelect={(candidateId) => {
              if (!candidatePending) onSelectCandidate(candidateId);
            }}
            onPreview={(candidate) =>
              onOpenPreview(candidateLightboxPreview(candidate, asset.name, "image", ratio))
            }
          />
        )}
        {media.kind === "audio" && (
          <MediaPreview
            projectId={projectId}
            src={asset.filePath}
            kind="audio"
            ratio={ratio}
            state={asset.generationState}
          />
        )}
        {asset.type === "character" && <CharacterVoiceCard projectId={projectId} asset={asset} />}
        {asset.type === "scene" && (
          <SceneLightingBaseline
            value={parseLightingBaseline(asset.lightingBaseline)}
            pending={lightingPending}
            errorText={lightingError}
            onSave={onSaveLighting}
            onClear={() => onSaveLighting(null)}
          />
        )}
        <AssetDerivedRows
          projectId={projectId}
          derived={derived}
          candidatesById={derivedCandidatesById}
          ratio={ratio}
          onSelectCandidate={onSelectCandidate}
          onOpenPreview={(item) => onOpenPreview(fromDerivedPreviewItem(item))}
          baseAsset={asset}
          onDeriveTemplate={onDeriveTemplate}
          derivePendingKind={derivePendingKind}
          onAddView={onAddView}
          renderActions={(d) => (
            <AssetTagPanel
              mode="edit"
              tags={d.tags ?? []}
              onAdd={(tag) => onUpdateDerivedTags(d.id, [...(d.tags ?? []), tag])}
              onRemove={(tag) =>
                onUpdateDerivedTags(
                  d.id,
                  (d.tags ?? []).filter((x) => x !== tag),
                )
              }
            />
          )}
        />
      </div>
    </div>
  );
}
