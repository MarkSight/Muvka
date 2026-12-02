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
 * error（查询或 mutation 失败就地回显）；
 * 没有 permission_denied 分支。
 * 响应式：目录用固定缩略图构成紧凑条目，当前资产独立展示详情；窄屏在目录与详情之间切换。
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
import { AssetTagPanel, matchesAssetTags } from "@/components/assets/AssetTagPanel";
import { CharacterSheetConfirmation } from "@/components/assets/CharacterSheetConfirmation";
import { CreateAssetDialog } from "@/components/assets/CreateAssetDialog";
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
import {
  ArrowLeft,
  ChevronRight,
  Download,
  Film,
  Image,
  Loader2,
  Monitor,
  Mountain,
  Music2,
  Package,
  Plus,
  Search,
  UserRound,
  X,
} from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type EpisodeAssetLink,
  selectAllUngeneratedDisabledReason,
  selectableUngeneratedIds,
  splitEpisodeAssetIds,
  ungeneratedCountsByType,
} from "./assetDefaultVisibilityModel";
import "./assetLibrary.css";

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

const ASSET_TYPE_ICONS = {
  character: UserRound,
  scene: Mountain,
  prop: Package,
  clip: Film,
  audio: Music2,
  gameplay_clip: Film,
  card_art: Image,
  ui_capture: Monitor,
} satisfies Record<AssetType, typeof Film>;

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
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");
  const [episodeFilter, setEpisodeFilter] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const catalogHeading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<"detail" | "catalog" | null>(null);
  const restoreAfterDelete = useRef<string | null>(null);
  const detailId = useId();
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

  const derivedByBase = useMemo(() => {
    const map = new Map<string, DerivedAsset[]>();
    for (const derived of data.data?.derivedAssets ?? []) {
      map.set(derived.baseAssetId, [...(map.get(derived.baseAssetId) ?? []), derived]);
    }
    return map;
  }, [data.data?.derivedAssets]);

  // 标签与关键字筛选后的全部类别资产：跨类别选择与批量生成读它，当前标签页的网格再按类型裁一次。
  const filteredAllTypes = useMemo(() => {
    const pool = data.data?.assets ?? [];
    const kw = keyword.trim().toLowerCase();
    return pool.filter(
      (a) =>
        // 标签取交集；派生资产匹配时仍展示它所属的主卡，方便找到实际匹配的素材。
        matchesAssetTags(tagFilter, a, derivedByBase.get(a.id)) &&
        (kw === "" ||
          a.name.toLowerCase().includes(kw) ||
          a.description.toLowerCase().includes(kw)),
    );
  }, [data.data?.assets, derivedByBase, tagFilter, keyword]);
  const filtered = useMemo(
    () => filteredAllTypes.filter((a) => a.type === typeFilter),
    [filteredAllTypes, typeFilter],
  );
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

  const visibleAssets = useMemo(
    () => gridSections.flatMap((section) => section.assets),
    [gridSections],
  );
  const inspected = visibleAssets.find((asset) => asset.id === inspectedId) ?? visibleAssets[0];
  const searchParams = useSearchParams();
  const requestedId = searchParams.get("objectId");
  const requestedKind = searchParams.get("objectKind");
  const appliedTarget = useRef<string | null>(null);

  useEffect(() => {
    if (!data.data) return; // Keep the previous selection while a new episode query is loading.
    setInspectedId(inspected?.id ?? null);
    if (!inspected) setMobileDetail(false);
  }, [data.data, inspected?.id]);

  // Deep links select the base asset once, opening its detail even on a narrow screen.
  useEffect(() => {
    const target = `${requestedKind}:${requestedId}`;
    if (!requestedId || !data.data || appliedTarget.current === target) return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    const asset = data.data.assets.find((item) => item.id === baseId);
    const nextType = TYPES.find((type) => type === asset?.type);
    if (!asset || !nextType) return;
    appliedTarget.current = target;
    setTypeFilter(nextType);
    setEpisodeFilter(null);
    setKeyword("");
    setTagFilter([]);
    setInspectedId(asset.id);
    setMobileDetail(true);
    pendingFocus.current = "detail";
  }, [requestedId, requestedKind, data.data]);

  useEffect(() => {
    if (pendingFocus.current === "detail" && mobileDetail && inspected?.id === inspectedId) {
      detailHeading.current?.focus();
      pendingFocus.current = null;
    } else if (pendingFocus.current === "catalog" && !mobileDetail) {
      const item = inspectedId ? document.getElementById(`asset-${inspectedId}`) : null;
      (item ?? catalogHeading.current)?.focus();
      pendingFocus.current = null;
    }
  }, [inspected?.id, inspectedId, mobileDetail]);

  useEffect(() => {
    if (
      !restoreAfterDelete.current ||
      !data.data ||
      inspected?.id === restoreAfterDelete.current ||
      (!inspected && mobileDetail)
    )
      return;
    restoreAfterDelete.current = null;
    if (document.activeElement === document.body) {
      (detailHeading.current ?? catalogHeading.current)?.focus();
    }
  }, [data.data, inspected, mobileDetail]);

  function inspect(assetId: string) {
    if (mobileDetail && inspectedId === assetId) {
      detailHeading.current?.focus();
      return;
    }
    pendingFocus.current = "detail";
    setInspectedId(assetId);
    setMobileDetail(true);
  }

  const removeAsset = useMutation({
    mutationFn: (assetId: string) =>
      api<{ ok: boolean; count: number }>(`/api/projects/${projectId}/assets/${assetId}`, {
        method: "DELETE",
      }),
    onSuccess: async (result, assetId) => {
      const removed = result.ok && result.count > 0;
      setOperationMessage(removed ? null : t.operationFailed);
      if (removed) {
        setSelected((current) =>
          current.has(assetId) ? toggleSelection(current, assetId) : current,
        );
        restoreAfterDelete.current = assetId;
      }
      invalidateTaskSubmissionQueries(queryClient, projectId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
        queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId] }),
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  async function confirmRemove(asset: Asset) {
    if (
      await confirm({
        title: asset.name,
        message: t.deleteConfirm,
        confirmLabel: t.delete,
        destructive: true,
      })
    ) {
      removeAsset.mutate(asset.id);
    }
  }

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
  const hasQueryFilters = Boolean(keyword.trim() || tagFilter.length || episodeFilter);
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
    <div className="asset-library-page" data-mobile-detail={mobileDetail && Boolean(inspected)}>
      <PageToolbar
        title={t.assets}
        bleed
        className="asset-library-toolbar"
        actions={
          <>
            <button
              type="button"
              className={`btn-ghost btn-sm ${showImport ? "bg-chip text-fg-heading" : ""}`}
              aria-expanded={showImport}
              aria-controls={showImport ? "asset-library-import" : undefined}
              onClick={() => {
                setMobileDetail(false);
                setShowImport((prev) => !prev);
              }}
            >
              <Download size={14} />
              {t.importFromProject}
            </button>
            {/* D-032 一视图一 CTA：空态（下方 EmptyState 的 primaryCta）出现时它是唯一 `.btn`，
                工具行的「New asset」降为 secondary；列表非空时恢复为 CTA。 */}
            <button
              type="button"
              className={`btn btn-sm ${data.data && filtered.length === 0 && !hasQueryFilters ? "btn-secondary" : ""}`}
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={14} />
              {t.newAsset}
            </button>
          </>
        }
      />

      {showImport && (
        <ImportRow
          projectId={projectId}
          ratio={ratio}
          typeLabels={typeLabels}
          onClose={() => setShowImport(false)}
        />
      )}

      <section className="panel asset-library-filters" aria-label={t.searchAssets}>
        <div className="asset-library-types" role="group" aria-label={t.assetType}>
          {visibleTypes.map((type) => {
            const Icon = ASSET_TYPE_ICONS[type];
            return (
              <button
                type="button"
                aria-pressed={typeFilter === type}
                key={type}
                className="btn btn-secondary asset-library-type"
                onClick={() => setTypeFilter(type)}
              >
                <Icon size={14} aria-hidden="true" />
                <span>{typeLabels[type]}</span>
                {(ungeneratedCounts[type] ?? 0) > 0 && (
                  <span className="chip bg-chip text-fg-muted tabular-nums">
                    <span aria-hidden="true">{ungeneratedCounts[type]}</span>
                    <span className="sr-only">
                      {ungeneratedCounts[type]} {t.assetsUngeneratedAria}
                    </span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <div className="asset-library-query">
          <div className="asset-library-search">
            <Search size={16} aria-hidden="true" />
            <input
              type="search"
              className="input"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder={t.searchAssets}
              aria-label={t.searchAssets}
            />
          </div>
          <select
            className="input"
            value={episodeFilter ?? ""}
            onChange={(event) => setEpisodeFilter(event.target.value || null)}
            aria-label={t.selectEpisode}
          >
            <option value="">{t.allEpisodes}</option>
            {(episodes.data?.episodes ?? []).map((ep) => (
              <option key={ep.id} value={ep.id}>
                EP{ep.episode} · {ep.name}
              </option>
            ))}
          </select>
        </div>
        {(availableTags.length > 0 || tagFilter.length > 0) && (
          <div className="asset-library-tags" role="group" aria-label={t.tagFilter}>
            <span className="text-12 text-fg-muted" aria-hidden="true">
              {t.tags}
            </span>
            <AssetTagPanel
              mode="filter"
              tags={[...new Set([...availableTags, ...tagFilter])]}
              selected={tagFilter}
              onToggle={(tag) =>
                setTagFilter((prev) =>
                  prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
                )
              }
              onClear={() => setTagFilter([])}
            />
          </div>
        )}
      </section>

      {operationMessage && (
        <div
          role="alert"
          className="whitespace-pre-line rounded-xl border border-status-danger-border bg-status-danger-soft p-3 text-14 text-status-danger-fg"
        >
          {operationMessage}
        </div>
      )}

      {/* 连贯性确认弹框：`useConfirm` 的 dialog 必须在组件树里渲染一次才会出现。 */}
      {dialog}

      <div className="asset-library-workbench">
        <section className="asset-library-catalog" aria-labelledby="asset-library-catalog-heading">
          <div className="asset-library-results-heading">
            <h2
              id="asset-library-catalog-heading"
              ref={catalogHeading}
              tabIndex={-1}
              className="asset-library-heading text-fg-heading"
            >
              {t.assetList}{" "}
              {data.data && (
                <span className="chip bg-chip text-fg-muted tabular-nums">
                  {visibleAssets.length}
                </span>
              )}
            </h2>
            <div className="asset-library-batch">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={selectableUngeneratedCount === 0}
                aria-describedby={selectAllReasonText ? "asset-library-batch-hint" : undefined}
                onClick={selectAllUngenerated}
              >
                {t.selectAllUngenerated}
                {selectableUngeneratedCount > 0 ? ` (${selectableUngeneratedCount})` : ""}
              </button>
              {selectAllReasonText && (
                // 禁用原因直接写在按钮旁，不只靠 title（触屏看不到）。
                <span
                  id="asset-library-batch-hint"
                  className="asset-library-batch-hint text-12 text-fg-muted"
                >
                  {selectAllReasonText}
                </span>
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

          {data.isError && (
            <div className="panel asset-library-feedback">
              <p role="alert" className="text-14 text-status-danger-fg">
                {t.creationSpaceLoadFailed}
              </p>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={data.isFetching}
                onClick={() => void data.refetch()}
              >
                {t.retry}
              </button>
            </div>
          )}
          {data.isLoading ? (
            <LoadingPanel label={t.loading} />
          ) : data.data ? (
            <div className="space-y-4">
              {gridSections.map((section) => (
                <div key={section.key} className="space-y-2">
                  {section.label && (
                    <h3 className="text-14 font-medium text-fg-muted">{section.label}</h3>
                  )}
                  <ul className="asset-library-grid">
                    {section.assets.map((asset) => (
                      <AssetCatalogTile
                        key={asset.id}
                        projectId={projectId}
                        asset={asset}
                        current={inspected?.id === asset.id}
                        detailId={detailId}
                        checked={selected.has(asset.id)}
                        onInspect={() => inspect(asset.id)}
                        onToggle={() => toggle(asset.id)}
                      />
                    ))}
                  </ul>
                </div>
              ))}
              {visibleAssets.length === 0 && (
                <div className="panel asset-library-empty">
                  {hasQueryFilters ? (
                    <div className="asset-library-feedback">
                      <p role="status" className="text-14 text-fg-muted">
                        {keyword.trim() ? t.workflowSearchEmpty : t.empty}
                      </p>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        onClick={() => {
                          setKeyword("");
                          setTagFilter([]);
                          setEpisodeFilter(null);
                        }}
                      >
                        {t.clearFilter}
                      </button>
                    </div>
                  ) : (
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
                  )}
                </div>
              )}
            </div>
          ) : null}
        </section>
        {inspected && (
          <section
            id={detailId}
            className="asset-library-detail"
            aria-labelledby={`${detailId}-heading`}
          >
            <button
              type="button"
              className="btn btn-secondary btn-sm asset-library-back"
              onClick={() => {
                if (!mobileDetail) {
                  document.getElementById(`asset-${inspected.id}`)?.focus();
                  return;
                }
                pendingFocus.current = "catalog";
                setMobileDetail(false);
              }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              {t.assetList}
            </button>
            <h2
              id={`${detailId}-heading`}
              ref={detailHeading}
              tabIndex={-1}
              className="asset-library-detail-title text-fg-heading"
            >
              {inspected.name}
            </h2>
            <AssetCard
              key={inspected.id}
              onRemove={() => void confirmRemove(inspected)}
              removePending={removeAsset.isPending}
              projectId={projectId}
              asset={inspected}
              ratio={ratio}
              derived={derivedByBase.get(inspected.id) ?? []}
              assetCandidates={candidatesByTarget.get(`asset:${inspected.id}:image`) ?? []}
              derivedCandidatesById={candidatesByTarget}
              onSelectCandidate={(candidateId) =>
                selectCandidate.mutate({ candidateId, assetId: inspected.id })
              }
              candidatePending={
                selectCandidate.isPending && selectCandidate.variables?.assetId === inspected.id
              }
              onOpenPreview={(item) => setPreview(item ?? assetLightboxPreview(inspected, ratio))}
              active={activeAssetImageTaskIds.has(inspected.id)}
              onDeriveTemplate={(kind) => deriveTemplate.mutate({ assetId: inspected.id, kind })}
              derivePendingKind={
                deriveTemplate.isPending && deriveTemplate.variables?.assetId === inspected.id
                  ? deriveTemplate.variables.kind
                  : null
              }
              onAddView={() => setAddViewFor(inspected)}
              lightingPending={
                saveLighting.isPending && saveLighting.variables?.assetId === inspected.id
              }
              lightingError={
                saveLighting.isError && saveLighting.variables?.assetId === inspected.id
                  ? taskSubmissionErrorMessage(saveLighting.error, t)
                  : null
              }
              onSaveLighting={(lighting) =>
                saveLighting.mutate({ assetId: inspected.id, lighting })
              }
              onOpenReference={() => setReference({ assetId: inspected.id, assetKind: "asset" })}
              onUpdateTags={(tags) => updateAssetTags.mutate({ assetId: inspected.id, tags })}
              onUpdateDerivedTags={(derivedId, tags) =>
                updateDerivedTags.mutate({ derivedId, tags })
              }
            />
          </section>
        )}
      </div>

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
  typeLabels,
  onClose,
}: {
  projectId: string;
  ratio: string;
  typeLabels: Record<AssetType, string>;
  onClose: () => void;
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
    <section
      id="asset-library-import"
      className="panel asset-library-import"
      aria-label={t.importFromProject}
    >
      <div className="asset-library-import-header">
        <div>
          <h2 className="text-14 font-medium text-fg-heading">{t.importFromProject}</h2>
          <p className="text-12 text-fg-subtle">{t.importSelectAssetsHint}</p>
        </div>
        <div className="asset-library-import-source">
          <select
            className="input min-w-0 w-full"
            disabled={projects.isLoading || importMut.isPending}
            value={sourceProjectId}
            onChange={(e) => {
              importMut.reset();
              setSourceProjectId(e.target.value);
              setSelectedImportIds(new Set());
              setImportTypeFilter("all");
              setImportNameFilter("");
            }}
            aria-label={t.chooseProject}
          >
            <option value="">
              {projects.isLoading
                ? t.loading
                : others.length === 0 && !projects.isError
                  ? t.noOtherProjects
                  : t.chooseProject}
            </option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-ghost btn-sm text-fg-muted"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {(projects.isError || sourceAssets.isError) && (
        <div className="asset-library-feedback">
          <p role="alert" className="text-14 text-status-danger-fg">
            {t.creationSpaceLoadFailed}
          </p>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => void (projects.isError ? projects.refetch() : sourceAssets.refetch())}
          >
            {t.retry}
          </button>
        </div>
      )}
      {sourceProjectId !== "" && (
        <>
          <div className="asset-library-import-filters">
            <select
              className="input"
              value={importTypeFilter}
              onChange={(event) => setImportTypeFilter(event.target.value as AssetType | "all")}
              aria-label={t.importTypeAria}
            >
              <option value="all">{t.importAllTypes}</option>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {typeLabels[type]}
                </option>
              ))}
            </select>
            <input
              type="search"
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

          {importMut.isError && (
            <p role="alert" className="text-14 text-status-danger-fg">
              {taskSubmissionErrorMessage(importMut.error, t)}
            </p>
          )}
          {sourceAssets.isLoading && (
            <p role="status" className="text-13 text-fg-muted">
              {t.loading}
            </p>
          )}
          <div className="asset-library-import-grid">
            {filteredSourceAssets.map((asset) => {
              const media = assetMedia(asset);
              return (
                <div key={asset.id} className="asset-library-import-tile">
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
                  </div>
                  <label className="asset-library-import-selection">
                    <input
                      type="checkbox"
                      className="shrink-0"
                      disabled={importMut.isPending}
                      checked={selectedImportIds.has(asset.id)}
                      onChange={() => toggleImportAsset(asset.id)}
                      aria-label={asset.name}
                    />
                    <span className="min-w-0 text-12 text-fg">{asset.name}</span>
                  </label>
                  <p className="truncate text-10 text-fg-subtle">
                    {typeLabels[asset.type as AssetType] ?? asset.type}
                  </p>
                </div>
              );
            })}
            {sourceAssets.isSuccess && filteredSourceAssets.length === 0 && (
              <p className="col-span-full text-12 text-fg-subtle">{t.empty}</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function AssetCatalogTile({
  projectId,
  asset,
  current,
  detailId,
  checked,
  onInspect,
  onToggle,
}: {
  projectId: string;
  asset: Asset;
  current: boolean;
  detailId: string;
  checked: boolean;
  onInspect: () => void;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const media = assetMedia(asset);
  const displayState = assetFailureSuppressedByAdoptedResult(asset)
    ? "succeeded"
    : asset.generationState;
  const Icon = media.kind === "video" ? Film : media.kind === "audio" ? Music2 : Image;
  return (
    <li className="asset-library-tile" data-current={current}>
      <button
        type="button"
        id={`asset-${asset.id}`}
        className="asset-library-tile-button"
        aria-current={current || undefined}
        aria-label={asset.name}
        aria-controls={current ? detailId : undefined}
        onClick={onInspect}
      >
        <div className="asset-library-thumbnail" aria-hidden="true">
          {media.kind === "image" && media.src && displayState !== "failed" ? (
            <MediaPreview
              projectId={projectId}
              src={media.src}
              kind="image"
              ratio="1:1"
              frame="micro"
              fit="cover"
              className="h-full w-full"
            />
          ) : (
            <Icon size={20} />
          )}
        </div>
        <div className="asset-library-tile-label">
          <span className="font-medium text-fg-heading">{asset.name}</span>
          <StateChip state={displayState} />
        </div>
        <ChevronRight className="asset-library-tile-arrow" size={14} aria-hidden="true" />
      </button>
      <label className="asset-library-tile-check">
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          aria-label={`${t.generateSelected}: ${asset.name}`}
        />
      </label>
    </li>
  );
}

/**
 * 单张资产卡片：预览在上、编辑和引用在下，标签、角色与派生操作各自换行。
 * 音频资产在同一预览区使用播放器，不留空画框。
 */
function AssetCard({
  projectId,
  asset,
  ratio: projectRatio,
  derived,
  assetCandidates,
  derivedCandidatesById,
  onRemove,
  removePending,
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
  onRemove: () => void;
  removePending: boolean;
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
    <article className="panel asset-library-card">
      <div className={`asset-library-preview${media.src ? " result-surface result-structured" : ""}`}>
        {media.kind === "audio" ? (
          <MediaPreview
            projectId={projectId}
            src={asset.filePath}
            kind="audio"
            ratio={ratio}
            state={asset.generationState}
            alt={asset.name}
          />
        ) : (
          <AdaptiveMediaRail
            projectId={projectId}
            src={media.src}
            kind={media.kind}
            ratio={ratio}
            state={displayState}
            alt={asset.name}
            onClick={media.src ? () => onOpenPreview() : undefined}
          />
        )}
      </div>
      <div className="asset-library-card-body">
        <div className="asset-library-edit">
          <AssetCardProcessing
            projectId={projectId}
            asset={asset}
            active={taskActive}
            headerLeading={null}
            headerMeta={
              <div className="asset-library-card-meta">
                <StateChip state={displayState} />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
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
        </div>
        <div className="asset-library-card-tags" role="group" aria-label={t.tags}>
          <AssetTagPanel
            mode="edit"
            tags={asset.tags ?? []}
            onAdd={(tag) => onUpdateTags([...(asset.tags ?? []), tag])}
            onRemove={(tag) => onUpdateTags((asset.tags ?? []).filter((x) => x !== tag))}
          />
        </div>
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
        <div className="asset-library-danger">
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={removePending}
            onClick={onRemove}
          >
            {t.delete}
          </button>
        </div>
      </div>
    </article>
  );
}
