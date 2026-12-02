"use client";

/**
 * 项目列表页：建项目、按名字过滤、回收站还原，以及项目卡上的删除对话框（移入回收站 / 彻底删除）。
 *
 * 边界：身份来自共享的当前用户 owner（`useCurrentUser`），项目列表读共享的 `["projects"]` 缓存
 * （`projectSummariesQueryOptions`）——本页不再自带身份或项目列表的第二份查询；全局设置入口由
 * `AccountDock` 负责，本文件不得引入设置弹窗（测试按原始文本断言）。
 *
 * 数据通道：`GET /api/projects`（列表与回收站）、`GET /api/scenarios`（可创建场景与未发布的模板）；
 * 写操作是建项目、`/trash`、`/restore` 与 `DELETE /{projectId}`，成功后失效项目摘要缓存。删除对话框
 * 打开时另取 `/deletion-preview` 拿各媒体类型的条数与字节数。
 *
 * 状态集合：列表加载中没有骨架，先渲染空网格；读失败给一条可重试的错误条（与「没有项目」分开），
 * 搜索无命中再给另一句提示；`me` 读失败在侧栏与主区各给一条重试提示；未登录跳 `/login`。
 *
 * 响应式：宽屏侧栏提供搜索；收为图标列或抽屉时，筛选框移到可滚动的工作区。
 * 项目卡按内容宽度排版，创建表单的场景选择在窄屏回到字段上方。
 *
 * 不变量：
 *   1. 删除预览绑定对话框的打开次序（`previewRequestRef`）：迟到的响应不得填进另一个项目的对话框；
 *   2. 被 `projectHomeSettings.test.ts` 与 `projects/projectDeletionUi.test.ts` 按源码文本扫描：删除
 *      按钮的 `aria-label` 与 `stopPropagation` 写法、场景列表的三个派生数组必须保留。
 */

import "@/components/projects/projectLibrary.css";
import { StateChip } from "@/components/StateChip";
import { ProjectArchiveExportDialog } from "@/components/projects/ProjectArchiveExportDialog";
import { AccountDock, AccountSettingsHost } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { SidebarDrawer } from "@/components/shell/SidebarDrawer";
import { StudioMark } from "@/components/shell/StudioMark";
import { useIsDrawerViewport, useSidebarCollapse } from "@/components/shell/sidebarCollapse";
import { useModalDialog } from "@/components/useModalDialog";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import { uploadProjectArchive } from "@/lib/client/projectArchiveUpload";
import {
  type ProjectListIntent,
  type ProjectSummaryDto,
  invalidateProjectSummaries,
  parseProjectListIntent,
  projectSummariesQueryOptions,
  projectTypeDisplayName,
} from "@/lib/client/projects";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ScenarioSummaryDto,
  scenarioDisplayDescription,
  scenarioDisplayName,
  summaryDisplay,
} from "@/lib/scenarios/display";
import { DEFAULT_ENTRY_STAGE_ID, DEFAULT_SCENARIO_ID } from "@/lib/scenarios/registry";
import { DEFAULT_PROMO_PURPOSE, PromoPurposeSchema, scenarioSourceKind } from "@muvka/shared";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
  calculateVideoDimensions,
  normalizeResolution,
} from "@muvka/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  Film,
  Home,
  Library,
  LogOut,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactElement,
  cloneElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

/** 删除预览按媒体类型分组的三类文件。 */
type MediaKind = "image" | "video" | "audio";

/** `/deletion-preview` 的响应：`bytes` 单位 bytes，`missingCount` 是数据库有引用但文件已丢失的条数。 */
interface DeletionPreview {
  projectId: string;
  /** 服务端判定的当前档位：已在回收站（`deletedAt > 0`）为 `purge`，否则 `trash`。 */
  mode: "trash" | "purge";
  /** 项目进入回收站的时间，单位 ms（epoch）；0 表示不在回收站。 */
  deletedAt: number;
  media: Record<MediaKind, { count: number; bytes: number; missingCount: number }>;
}

const PROMO_ASPECT_OPTIONS = ["16:9", "9:16"] as const;
const PROMO_LOCALE_OPTIONS = ["zh", "en"] as const;
type PromoAspect = (typeof PROMO_ASPECT_OPTIONS)[number];
type PromoLocale = (typeof PROMO_LOCALE_OPTIONS)[number];

/** 建项目表单的默认值；按场景给两套，见下面两个常量。 */
type ProjectCreateDefaults = {
  /** 集数（game_promo 下作为片段数）。 */
  episodeCount: number;
  /** 单集时长，单位秒。 */
  episodeDurationSec: number;
  /** 项目默认画幅，取值来自共享的 `VIDEO_RATIO_OPTIONS`。 */
  videoRatio: string;
  /** 默认画幅集合：漫剧固定 `9:16`，买量两档都给；表单只对买量场景展示这两组勾选。 */
  aspectSet: PromoAspect[];
  /** 默认语言集合：漫剧固定 `en`，买量中英都给。 */
  localeSet: PromoLocale[];
  promoPurpose: typeof DEFAULT_PROMO_PURPOSE;
};

/** 漫剧（含其他非买量场景）的建项目默认值：60 集 × 90 秒竖屏。 */
const COMIC_DRAMA_CREATE_DEFAULTS = {
  episodeCount: 60,
  episodeDurationSec: 90,
  videoRatio: DEFAULT_VIDEO_RATIO,
  aspectSet: ["9:16"],
  localeSet: ["en"],
  promoPurpose: DEFAULT_PROMO_PURPOSE,
} satisfies Omit<ProjectCreateDefaults, "aspectSet" | "localeSet"> & {
  aspectSet: readonly [PromoAspect];
  localeSet: readonly [PromoLocale];
};

/** 买量（`game_promo`）的建项目默认值：12 条 × 30 秒，画幅与语言全给。 */
const GAME_PROMO_CREATE_DEFAULTS = {
  episodeCount: 12,
  episodeDurationSec: 30,
  videoRatio: "16:9",
  aspectSet: PROMO_ASPECT_OPTIONS,
  localeSet: PROMO_LOCALE_OPTIONS,
  promoPurpose: DEFAULT_PROMO_PURPOSE,
} satisfies Omit<ProjectCreateDefaults, "aspectSet" | "localeSet"> & {
  aspectSet: readonly [PromoAspect, PromoAspect];
  localeSet: readonly [PromoLocale, PromoLocale];
};

/**
 * 取某个场景的建项目默认值。
 *
 * 只区分 `game_promo` 与其他场景，未发布/自定义场景一律落回漫剧那一套。两个集合数组在这里展开拷贝，
 * 调用方改表单状态时不会污染常量（常量本身是只读元组）。
 */
function getProjectCreateDefaults(projectType: string): ProjectCreateDefaults {
  const defaults =
    projectType === "game_promo" ? GAME_PROMO_CREATE_DEFAULTS : COMIC_DRAMA_CREATE_DEFAULTS;
  return {
    ...defaults,
    aspectSet: [...defaults.aspectSet],
    localeSet: [...defaults.localeSet],
  };
}

/**
 * 项目列表页面：持有建项目与回收站/彻底删除/还原四个写操作，以及删除对话框的全部本地状态。
 *
 * 建表单的字段状态按场景重置（`projectType` 变化时用默认值覆盖）；`releasedBytes` 记录彻底删除后
 * 服务端回报的释放空间，用于成功提示，null 表示还没有结果可显示。
 */
function ProjectsPage() {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [projectType, setProjectType] = useState(DEFAULT_SCENARIO_ID);
  const [name, setName] = useState("");
  const [intro, setIntro] = useState("");
  const [genre, setGenre] = useState<(typeof PROJECT_GENRE_OPTIONS)[number]>(
    PROJECT_GENRE_OPTIONS[0],
  );
  const [artStyle, setArtStyle] = useState<(typeof PROJECT_ART_STYLE_OPTIONS)[number]>(
    PROJECT_ART_STYLE_OPTIONS[0],
  );
  const initialCreateDefaults = getProjectCreateDefaults(DEFAULT_SCENARIO_ID);
  const [episodeCount, setEpisodeCount] = useState(initialCreateDefaults.episodeCount);
  const [episodeDurationSec, setEpisodeDurationSec] = useState(
    initialCreateDefaults.episodeDurationSec,
  );
  const [videoRatio, setVideoRatio] = useState(initialCreateDefaults.videoRatio);
  const [imageQuality, setImageQuality] = useState(DEFAULT_RESOLUTION);
  const [promoPurpose, setPromoPurpose] = useState(DEFAULT_PROMO_PURPOSE);
  const [aspectSet, setAspectSet] = useState<PromoAspect[]>(initialCreateDefaults.aspectSet);
  const [localeSet, setLocaleSet] = useState<PromoLocale[]>(initialCreateDefaults.localeSet);
  const [deleteProject, setDeleteProject] = useState<ProjectSummaryDto | null>(null);
  const [deletePreview, setDeletePreview] = useState<DeletionPreview | null>(null);
  const [deleteMode, setDeleteMode] = useState<"trash" | "purge">("trash");
  const [selectedMediaKinds, setSelectedMediaKinds] = useState<MediaKind[]>([]);
  const [releasedBytes, setReleasedBytes] = useState<number | null>(null);
  // D-011：删除预览的请求序号与加载/失败状态。预览始终绑定对话框当前的项目，
  // 迟到或过期的响应一律丢掉，不填进另一个项目的对话框。
  const previewRequestRef = useRef(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  // D-1113：项目包导出、克隆与分块上传状态
  const [exportProject, setExportProject] = useState<ProjectSummaryDto | null>(null);
  const [duplicateProject, setDuplicateProject] = useState<ProjectSummaryDto | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // D-008/F-010：本页是列表意图的消费方。首页书架只发 `projectListHref({mode})`，
  // 意图本身由共享的 projects owner 解析，两边对 `?q=` / `?search=1` / `?create=1` 的约定一致。
  const [intent, setIntent] = useState<ProjectListIntent>({ mode: "browse", query: "" });
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  // D-005/D-016：身份只从当前用户 owner 取，本页不再自己声明 `["me"]` 查询与更窄的用户 DTO。
  const me = useCurrentUser();

  useEffect(() => {
    if (me.data && !me.data.user) router.push("/login");
  }, [me.data, router]);

  // 只在挂载后解析 URL（不在渲染期间读）：首次客户端渲染要和服务端 HTML 一致，
  // 而 `/projects` 没有为 useSearchParams 包 Suspense 边界。
  useEffect(() => {
    const parsed = parseProjectListIntent(window.location.search);
    setIntent(parsed);
    if (parsed.mode === "create") setShowCreate(true);
    if (parsed.query) setSearchQuery(parsed.query);
  }, []);

  // D-007/D-016：`/api/projects` 只保留这一份缓存，与首页书架共用。
  const projects = useQuery({
    ...projectSummariesQueryOptions(),
    enabled: !!me.data?.user,
  });

  // 管理员配置的场景列表：已发布且可用的场景可创建；未发布但已对象化的模板只作为锁定预览展示。
  const scenarios = useQuery({
    queryKey: ["scenarios"],
    queryFn: () => api<{ scenarios: ScenarioSummaryDto[] }>("/api/scenarios"),
    enabled: !!me.data?.user,
  });
  // 三个派生数组分工：`publishedScenarios` 是建表单渲染的全部卡片（含不可用、禁用的那些），
  // `selectable` 是其中可创建的，`templateScenarios` 是未发布模板的锁定预览。
  const publishedScenarios = useMemo(
    () => (scenarios.data?.scenarios ?? []).filter((s) => s.published),
    [scenarios.data?.scenarios],
  );
  const selectable = useMemo(
    () => publishedScenarios.filter((s) => s.available),
    [publishedScenarios],
  );
  const templateScenarios = useMemo(
    () => (scenarios.data?.scenarios ?? []).filter((s) => !s.published && s.available),
    [scenarios.data?.scenarios],
  );

  // 列表加载或变化时保持选中项有效：选中项不在可创建集合里时落回 comic_drama；没有 comic_drama
  // 就用第一个可创建场景；一个都没有时不动选中项，创建按钮保持禁用（D12）。
  useEffect(() => {
    if (!scenarios.data) return;
    if (selectable.some((s) => s.id === projectType)) return;
    const fallback = selectable.find((s) => s.id === DEFAULT_SCENARIO_ID) ?? selectable[0];
    if (fallback) setProjectType(fallback.id);
  }, [scenarios.data, selectable, projectType]);

  /** 切换场景时把建表单里与场景相关的字段重置为该场景的默认值；名字、简介、题材不重置。 */
  useEffect(() => {
    const defaults = getProjectCreateDefaults(projectType);
    setEpisodeCount(defaults.episodeCount);
    setEpisodeDurationSec(defaults.episodeDurationSec);
    setVideoRatio(defaults.videoRatio);
    setAspectSet(defaults.aspectSet);
    setLocaleSet(defaults.localeSet);
    setPromoPurpose(defaults.promoPurpose);
  }, [projectType]);

  /**
   * 以 brief（项目简介）为素材来源的场景没有原著可改编：简介就是它第一份规划文档的输入，
   * 简介为空等于建出一个什么都生成不了的项目。服务端同样拦这一条（`project_brief_required`），
   * 这里只是不让用户先建出一个死项目。
   */
  const selectedScenario = useMemo(
    () => scenarios.data?.scenarios.find((s) => s.id === projectType),
    [scenarios.data?.scenarios, projectType],
  );
  const briefRequired = selectedScenario ? scenarioSourceKind(selectedScenario) === "brief" : false;

  /**
   * `?q=` 意图对已加载列表做展示过滤。
   *
   * 只是共享 `/api/projects` 读模型之上的过滤，不会另开一份查询；清空输入框就恢复完整列表。
   * 只按项目名匹配（转小写后包含），不搜题材或简介。
   */
  const visibleProjects = useMemo(() => {
    const rows = projects.data?.projects ?? [];
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter((project) => project.name.toLowerCase().includes(needle));
  }, [projects.data?.projects, searchQuery]);

  /** 项目场景的落地阶段；场景列表里查不到（已删除或自定义类型）时回落到 `novel`。 */
  const entryStageFor = (type: string): string =>
    scenarios.data?.scenarios.find((s) => s.id === type)?.entryStage ?? DEFAULT_ENTRY_STAGE_ID;

  /**
   * 建项目：成功后失效项目摘要缓存，把表单收回默认场景，并跳到该场景的落地阶段。
   *
   * 重置里的 60 / 90 与 `COMIC_DRAMA_CREATE_DEFAULTS` 是同一组数值（这里按默认场景写死），
   * 改默认值时两处都要动。失败走反馈条，`mergeKey` 让同类错误只留一条。
   */
  const createProject = useMutation({
    mutationFn: () =>
      api<{ project: ProjectSummaryDto }>("/api/projects", {
        method: "POST",
        json: {
          name,
          projectType,
          intro,
          genre,
          artStyle,
          episodeCount,
          episodeDurationSec,
          videoRatio,
          imageQuality,
          promoPurpose,
        },
      }),
    onSuccess: (data) => {
      void invalidateProjectSummaries(queryClient);
      setShowCreate(false);
      setProjectType(DEFAULT_SCENARIO_ID);
      setName("");
      setIntro("");
      setGenre(PROJECT_GENRE_OPTIONS[0]);
      setArtStyle(PROJECT_ART_STYLE_OPTIONS[0]);
      setEpisodeCount(60);
      setEpisodeDurationSec(90);
      setVideoRatio(DEFAULT_VIDEO_RATIO);
      setImageQuality(DEFAULT_RESOLUTION);
      setPromoPurpose(DEFAULT_PROMO_PURPOSE);
      setAspectSet(getProjectCreateDefaults(DEFAULT_SCENARIO_ID).aspectSet);
      setLocaleSet(getProjectCreateDefaults(DEFAULT_SCENARIO_ID).localeSet);
      router.push(`/p/${data.project.id}/${entryStageFor(data.project.projectType)}`);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-create" });
    },
  });

  /** 移入回收站：成功后刷新摘要列表并关闭对话框；要删的媒体类型由对话框里的勾选决定。 */
  const trashProject = useMutation({
    mutationFn: (input: { projectId: string; mediaKinds: MediaKind[] }) =>
      api(`/api/projects/${input.projectId}/trash`, {
        method: "POST",
        json: { mediaKinds: input.mediaKinds },
      }),
    onSuccess: () => {
      void invalidateProjectSummaries(queryClient);
      closeDeleteDialog();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToTrashProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-trash" });
    },
  });

  /**
   * 彻底删除：成功后把服务端回报的释放空间写进 `releasedBytes` 做提示条。
   *
   * 这里不清 `releasedBytes`（提示要继续显示），清的是对话框自身的状态。
   */
  const purgeProject = useMutation({
    mutationFn: (input: { projectId: string; mediaKinds: MediaKind[] }) =>
      api<{ releasedBytes: number }>(`/api/projects/${input.projectId}`, {
        method: "DELETE",
        json: { mediaKinds: input.mediaKinds },
      }),
    onSuccess: (data) => {
      setReleasedBytes(data.releasedBytes);
      void invalidateProjectSummaries(queryClient);
      setDeleteProject(null);
      setDeletePreview(null);
      setSelectedMediaKinds([]);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToPurgeProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-purge" });
    },
  });

  /** 从回收站还原：只刷新摘要列表，不动对话框与提示状态。 */
  const restoreProject = useMutation({
    mutationFn: (projectId: string) =>
      api(`/api/projects/${projectId}/restore`, {
        method: "POST",
      }),
    onSuccess: () => invalidateProjectSummaries(queryClient),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToRestoreProject;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-restore" });
    },
  });

  /** D-1113：复制项目（克隆） */
  const cloneProject = useMutation({
    mutationFn: (target: ProjectSummaryDto) =>
      api<{ projectId: string; taskId: string }>(`/api/projects/${target.id}/clone`, {
        method: "POST",
        json: {
          name: interpolateMessage(t.projectCloneDefaultName ?? "{name} copy", {
            name: target.name,
          }),
        },
      }),
    onSuccess: () => {
      void invalidateProjectSummaries(queryClient);
      setDuplicateProject(null);
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.uiTaskFailure;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-clone" });
    },
  });

  /** D-1113：分块上传项目包 */
  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = "";
    setUploading(true);
    setUploadPercent(0);
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      await uploadProjectArchive({
        file,
        onProgress: setUploadPercent,
        signal: controller.signal,
      });
      void invalidateProjectSummaries(queryClient);
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : t.projectImportFailed;
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "project-import" });
    } finally {
      setUploading(false);
      uploadAbortRef.current = null;
    }
  };

  const cancelUpload = () => {
    uploadAbortRef.current?.abort();
    setUploading(false);
  };

  /** 退出登录：请求成功才跳登录页，任何时候都复位按钮的忙碌状态。 */
  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await api("/api/auth/logout", { method: "POST" });
      router.push("/login");
    } finally {
      setLoggingOut(false);
    }
  }

  /**
   * 打开删除对话框并拉取删除预览。
   *
   * 每次打开都先重置对话框状态，再领一个请求序号；`mode` 只决定对话框里预选的档位，不改变预览内容。
   * 预览里有文件的媒体类型默认全部勾选，让用户从「全删」开始取消。
   */
  async function openDeleteDialog(project: ProjectSummaryDto, mode: "trash" | "purge" = "trash") {
    setDeleteProject(project);
    setDeletePreview(null);
    setDeleteMode(mode);
    setReleasedBytes(null);
    setSelectedMediaKinds([]);
    setPreviewError(false);
    setPreviewLoading(true);
    // D-011：每次打开对话框都领一个请求序号。对话框已关闭或已换成另一个项目时，慢响应不能
    // 再填进当前的对话框——过期响应直接丢；预览失败显示重试，而不是一直转圈。
    const requestId = ++previewRequestRef.current;
    try {
      const preview = await api<DeletionPreview>(`/api/projects/${project.id}/deletion-preview`);
      if (previewRequestRef.current !== requestId) return;
      setDeletePreview(preview);
      setSelectedMediaKinds(
        (Object.entries(preview.media) as [MediaKind, DeletionPreview["media"][MediaKind]][])
          .filter(([, summary]) => summary.count > 0)
          .map(([kind]) => kind),
      );
    } catch {
      if (previewRequestRef.current !== requestId) return;
      setPreviewError(true);
    } finally {
      if (previewRequestRef.current === requestId) setPreviewLoading(false);
    }
  }

  /** 关闭对话框：先递增请求序号作废在途预览，再把对话框状态清回初始值。 */
  function closeDeleteDialog() {
    if (trashProject.isPending || purgeProject.isPending) return;
    previewRequestRef.current += 1;
    setDeleteProject(null);
    setDeletePreview(null);
    setSelectedMediaKinds([]);
    setReleasedBytes(null);
    setDeleteMode("trash");
    setPreviewError(false);
    setPreviewLoading(false);
  }

  /** 预览失败后的重试：按当前对话框的项目与档位重新打开一次。 */
  function retryDeletePreview() {
    if (deleteProject) void openDeleteDialog(deleteProject, deleteMode);
  }

  /**
   * 勾/取消画幅：至少保留一项（取消最后一项会被忽略），并把主画幅设为集合里的第一项。
   *
   * 集合按勾选顺序增长，取消后再勾回来会排到末尾，主画幅随之变化。
   */
  function updateAspectSet(aspect: PromoAspect, checked: boolean) {
    const next = checked
      ? [...new Set([...aspectSet, aspect])]
      : aspectSet.filter((value) => value !== aspect);
    if (next.length === 0) return;
    setAspectSet(next);
    setVideoRatio(next[0] ?? DEFAULT_VIDEO_RATIO);
  }

  /** 勾/取消语言：同样至少保留一项，取消最后一项被忽略。 */
  function updateLocaleSet(locale: PromoLocale, checked: boolean) {
    const next = checked
      ? [...new Set([...localeSet, locale])]
      : localeSet.filter((value) => value !== locale);
    if (next.length === 0) return;
    setLocaleSet(next);
  }

  function toggleMediaKind(kind: MediaKind) {
    setSelectedMediaKinds((current) =>
      current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind],
    );
  }

  /** 确认删除：按当前档位走移入回收站或彻底删除，媒体类型用对话框里的勾选。 */
  function confirmDelete() {
    if (!deleteProject) return;
    if (deleteMode === "trash") {
      trashProject.mutate({ projectId: deleteProject.id, mediaKinds: selectedMediaKinds });
    } else {
      purgeProject.mutate({ projectId: deleteProject.id, mediaKinds: selectedMediaKinds });
    }
  }

  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const deleteModalRef = useModalDialog(Boolean(deleteProject), closeDeleteDialog, deleteCancelRef);
  const cloneCancelRef = useRef<HTMLButtonElement>(null);
  const cloneDialogRef = useModalDialog(
    Boolean(duplicateProject),
    () => setDuplicateProject(null),
    cloneCancelRef,
  );
  const drawerMode = useIsDrawerViewport();
  const { collapsed } = useSidebarCollapse();
  const compactSearch = drawerMode || collapsed;
  const deleteModalTitleId = useId();
  const deleteModalDescriptionId = useId();

  useEffect(() => {
    if (intent.mode === "search") searchInputRef.current?.focus();
  }, [intent]);

  // 同一筛选框：宽屏在侧栏；收窄时移入工作区，抽屉关闭时也能消费搜索意图。
  const filter = (
    <div className="library-search">
      <Search size={16} aria-hidden="true" />
      <input
        ref={searchInputRef}
        className="input"
        type="search"
        value={searchQuery}
        onChange={(event) => setSearchQuery(event.target.value)}
        placeholder={t.projectsSearchPlaceholder}
        aria-label={t.projectsSearchPlaceholder}
        data-testid="projects-search"
      />
    </div>
  );

  return (
    <div className="studio-library flex h-screen overflow-hidden">
      {/* 这里用视口高度而不是容器高度：本外壳是 flex 行（与 /p/[projectId]/layout.tsx 同构），
          而容器高度配的是 `w-full shrink-0`——在 flex 行里会让侧栏吃掉整个视口、把 <main> 挤出屏幕。
          容器高度只适用于网格拥有的侧栏，例如首页的 .creation-rail。 */}
      <SidebarDrawer resetKey={showCreate ? "create" : "browse"}>
        <AppSidebar
          collapsible={!drawerMode}
          ariaLabel={t.appName}
          brand={
            <Link
              href="/"
              className="sidebar-item flex items-center gap-2 px-2 text-13 font-medium text-fg-heading"
              title={t.appName}
              aria-label={t.appName}
            >
              <StudioMark />
              <span className="font-display" data-rail-collapsible>
                {t.appName}
              </span>
            </Link>
          }
          primaryAction={
            <button
              type="button"
              className="sidebar-item btn btn-secondary w-full gap-2"
              onClick={() => setShowCreate(true)}
              title={t.newProject}
              aria-label={t.newProject}
            >
              <Plus size={15} aria-hidden="true" />
              <span data-rail-collapsible>{t.newProject}</span>
            </button>
          }
          search={!compactSearch ? filter : undefined}
          navigation={
            <Link
              href="/"
              className="sidebar-item btn-ghost flex items-center gap-2"
              title={t.creationHomeBackToCreate}
              aria-label={t.creationHomeBackToCreate}
            >
              <Home size={16} aria-hidden="true" />
              <span data-rail-collapsible>{t.creationHomeBackToCreate}</span>
            </Link>
          }
          status={
            me.isError ? (
              <div className="rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-2 text-12 text-status-danger-fg">
                {t.errNetwork}
              </div>
            ) : null
          }
          account={<AccountDock />}
        />
      </SidebarDrawer>
      <AccountSettingsHost />
      <main className={`flex min-w-0 flex-1 flex-col overflow-hidden ${drawerMode ? "pt-11" : ""}`}>
        <PageToolbar
          className="library-toolbar"
          title={t.projectLibrary}
          actions={
            <>
              {/* D-001：项目列表不再是应用入口，创建首页在 `/`，本页必须仍能从那里到达。 */}
              {/* F-103：窄屏下三个文字按钮加标题超出 390px 视口，返回入口收成图标，右侧留满 16px 边距。 */}
              <Link
                href="/"
                className="btn-ghost library-tool"
                aria-label={t.creationHomeBackToCreate}
                title={t.creationHomeBackToCreate}
              >
                <Home size={15} aria-hidden="true" />
                <span className="hidden sm:inline">{t.creationHomeBackToCreate}</span>
              </Link>
              <button
                type="button"
                className="btn-ghost library-tool"
                aria-label={t.logout}
                title={t.logout}
                onClick={logout}
                disabled={loggingOut}
              >
                <LogOut size={15} aria-hidden="true" />
                <span className="hidden lg:inline">{t.logout}</span>
              </button>
              <button
                type="button"
                className="btn-ghost library-tool"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                aria-label={t.projectImport}
                title={t.projectImport}
              >
                <Upload size={15} aria-hidden="true" />
                <span className="hidden sm:inline">{t.projectImport}</span>
              </button>
              {/* D-008：空态时入口在侧栏与空态卡片 CTA，页头这一个隐藏，避免三处并列。 */}
              {showHeaderNewProject(projects.data?.projects.length) && (
                <button
                  type="button"
                  className={showCreate ? "btn btn-secondary" : "btn"}
                  onClick={() => setShowCreate(true)}
                  aria-label={t.newProject}
                  title={t.newProject}
                >
                  {/* F-093：390px 下页头已有两个文字按钮，新建项目收成图标，不再被截断。 */}
                  <Plus size={15} aria-hidden="true" />
                  <span className="hidden sm:inline">{t.newProject}</span>
                </button>
              )}
            </>
          }
        />
        <div className="library-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="library-workspace">
            {compactSearch && filter}
            {uploading && (
              <div className="flex items-center justify-between rounded-lg border border-accent/40 bg-accent-soft p-3 text-13 text-fg">
                <div className="flex items-center gap-2">
                  <StateChip state="running" showSpinner />
                  <span>
                    {interpolateMessage(t.projectImportUploading, { percent: uploadPercent })}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-ghost btn-xs text-fg-muted hover:text-fg"
                  onClick={cancelUpload}
                >
                  {t.projectImportCancel}
                </button>
              </div>
            )}

            {me.isError && (
              <div className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-13 text-status-danger-fg">
                <div>{t.errNetwork}</div>
                <button type="button" className="btn-ghost mt-2" onClick={() => void me.refetch()}>
                  {t.retry}
                </button>
              </div>
            )}

            {showCreate && (
              <section
                className="library-create library-glass"
                aria-labelledby="library-create-title"
              >
                <header className="library-section-title">
                  <Plus size={18} aria-hidden="true" />
                  <h2 id="library-create-title">{t.newProject}</h2>
                </header>
                <div className="library-create-layout">
                  <div className="library-scenarios">
                    <span className="text-12 font-medium text-fg-muted">{t.scenarioLabel}</span>
                    <div className="library-scenario-list">
                      {publishedScenarios.map((scenario) => {
                        const selected = projectType === scenario.id;
                        const display = summaryDisplay(scenario);
                        return (
                          <button
                            type="button"
                            key={scenario.id}
                            aria-pressed={selected}
                            disabled={!scenario.available}
                            onClick={() => setProjectType(scenario.id)}
                            className={`rounded-xl border p-2 text-left text-12 disabled:cursor-not-allowed disabled:opacity-50 ${
                              selected
                                ? "border-accent bg-accent-soft text-fg-heading"
                                : "border-line text-fg hover:border-accent"
                            }`}
                          >
                            <span className="flex items-center justify-between gap-2 font-medium">
                              {selected && (
                                <Check
                                  size={14}
                                  aria-hidden="true"
                                  className="library-brand order-last shrink-0"
                                />
                              )}
                              {scenarioDisplayName(display, t as Record<string, string>)}
                            </span>
                            <span className="mt-0.5 block text-11 text-fg-subtle">
                              {scenario.available
                                ? scenarioDisplayDescription(display, t as Record<string, string>)
                                : t.comingSoon}
                            </span>
                          </button>
                        );
                      })}
                      {scenarios.data && selectable.length === 0 && (
                        <p className="text-12 text-fg-subtle">{t.noScenarioAvailable}</p>
                      )}
                    </div>
                    {templateScenarios.length > 0 && (
                      <div className="space-y-1 pt-2">
                        <span className="text-12 text-fg-subtle">
                          {(t as Record<string, string | undefined>).scenarioTemplates ??
                            t.scenarioTemplates}
                        </span>
                        <div className="library-scenario-list">
                          {templateScenarios.map((scenario) => {
                            const display = summaryDisplay(scenario);
                            return (
                              <button
                                type="button"
                                key={scenario.id}
                                disabled
                                className="rounded-xl border border-line p-2 text-left text-12 opacity-60"
                              >
                                <span className="block font-medium text-fg">
                                  {scenarioDisplayName(display, t as Record<string, string>)}
                                </span>
                                <span className="mt-0.5 block text-11 text-fg-subtle">
                                  {(t as Record<string, string | undefined>)
                                    .scenarioTemplateLocked ?? t.scenarioTemplateLocked}{" "}
                                  ·{" "}
                                  {templateGraphSizeLabel(
                                    scenario.objectGraph.objects.length,
                                    scenario.stageGraph.nodes.length,
                                    t,
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="library-fields">
                    <Field label={t.projectName}>
                      <input
                        className="input"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </Field>
                    <Field label={briefRequired ? `${t.projectIntro} *` : t.projectIntro}>
                      <textarea
                        className="input min-h-24 resize-y"
                        value={intro}
                        onChange={(e) => setIntro(e.target.value)}
                      />
                    </Field>
                    {briefRequired && (
                      <p className="-mt-2 text-12 text-fg-subtle">{t.projectBriefRequired}</p>
                    )}
                    <div className="library-field-pair">
                      <Field label={t.genre}>
                        <select
                          className="input"
                          value={genre}
                          onChange={(e) => setGenre(e.target.value as typeof genre)}
                        >
                          {PROJECT_GENRE_OPTIONS.map((option) => (
                            <option key={option} value={option}>
                              {t[`genre_${option}` as keyof typeof t]}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label={t.artStyle}>
                        <select
                          className="input"
                          value={artStyle}
                          onChange={(e) => setArtStyle(e.target.value as typeof artStyle)}
                        >
                          {PROJECT_ART_STYLE_OPTIONS.map((option) => (
                            <option key={option} value={option}>
                              {t[`artStyle_${option}` as keyof typeof t]}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </div>
                    <div className="library-spec-fields">
                      <Field
                        label={projectType === "game_promo" ? t.promoPlanClipCount : t.episodeCount}
                      >
                        <input
                          className="input"
                          type="number"
                          min={1}
                          value={episodeCount}
                          onChange={(e) => setEpisodeCount(Number(e.target.value))}
                        />
                      </Field>
                      <Field
                        label={
                          projectType === "game_promo"
                            ? t.promoDefaultClipDuration
                            : t.episodeDurationSec
                        }
                      >
                        <input
                          className="input"
                          type="number"
                          min={1}
                          value={episodeDurationSec}
                          onChange={(e) => setEpisodeDurationSec(Number(e.target.value))}
                        />
                      </Field>
                      <Field label={t.videoRatio}>
                        <select
                          className="input"
                          value={videoRatio}
                          onChange={(e) => setVideoRatio(e.target.value)}
                        >
                          {VIDEO_RATIO_OPTIONS.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label={t.resolution}>
                        <select
                          className="input"
                          value={normalizeResolution(imageQuality)}
                          onChange={(e) => setImageQuality(e.target.value)}
                        >
                          {RESOLUTION_OPTIONS.map((q) => (
                            <option key={q} value={q}>
                              {q}
                            </option>
                          ))}
                        </select>
                      </Field>
                    </div>
                    {projectType === "game_promo" && (
                      <div className="library-field-pair">
                        <fieldset className="min-w-0">
                          <legend className="mb-1 text-12 font-medium text-fg-muted">
                            {t.promoDefaultAspectSet}
                          </legend>
                          <div className="flex min-h-10 flex-wrap items-center gap-3 rounded-lg border border-line px-3">
                            {PROMO_ASPECT_OPTIONS.map((aspect) => (
                              <label
                                key={aspect}
                                className="inline-flex items-center gap-1.5 text-13"
                              >
                                <input
                                  type="checkbox"
                                  checked={aspectSet.includes(aspect)}
                                  disabled={aspectSet.length === 1 && aspectSet.includes(aspect)}
                                  onChange={(event) =>
                                    updateAspectSet(aspect, event.target.checked)
                                  }
                                />
                                {aspect}
                              </label>
                            ))}
                          </div>
                        </fieldset>
                        <fieldset className="min-w-0">
                          <legend className="mb-1 text-12 font-medium text-fg-muted">
                            {t.promoDefaultLocales}
                          </legend>
                          <div className="flex min-h-10 flex-wrap items-center gap-3 rounded-lg border border-line px-3">
                            {PROMO_LOCALE_OPTIONS.map((locale) => (
                              <label
                                key={locale}
                                className="inline-flex items-center gap-1.5 text-13"
                              >
                                <input
                                  type="checkbox"
                                  checked={localeSet.includes(locale)}
                                  disabled={localeSet.length === 1 && localeSet.includes(locale)}
                                  onChange={(event) =>
                                    updateLocaleSet(locale, event.target.checked)
                                  }
                                />
                                {t[`promoLocale_${locale}` as keyof typeof t]}
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      </div>
                    )}
                    <p className="text-12 text-fg-subtle">
                      {t.outputSize}: {formatDimensions(videoRatio, imageQuality)}
                    </p>
                    {projectType === "game_promo" && (
                      <div>
                        <Field label={t.promoPurpose}>
                          <select
                            className="input"
                            value={promoPurpose}
                            onChange={(e) => setPromoPurpose(e.target.value as typeof promoPurpose)}
                          >
                            {PromoPurposeSchema.options.map((purpose) => (
                              <option key={purpose} value={purpose}>
                                {t[`promoPurpose_${purpose}` as keyof typeof t]}
                              </option>
                            ))}
                          </select>
                        </Field>
                        {promoPurpose === "official_trailer" && (
                          <span className="mt-1 block text-12 text-status-warning-fg">
                            {t.promoPurposeOfficialWarning}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                <div className="library-create-actions">
                  <button
                    type="button"
                    aria-busy={createProject.isPending}
                    className="btn"
                    disabled={
                      !name ||
                      (briefRequired && !intro.trim()) ||
                      createProject.isPending ||
                      !selectable.some((s) => s.id === projectType)
                    }
                    onClick={() => createProject.mutate()}
                  >
                    {createProject.isPending ? t.loading : t.create}
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setShowCreate(false)}>
                    {t.cancel}
                  </button>
                </div>
              </section>
            )}

            {releasedBytes !== null && (
              <div className="rounded-lg border border-status-success-border bg-status-success-soft px-3 py-2 text-13 text-status-success-fg">
                {t.projectReleasedSpace}: {formatBytes(releasedBytes)}
              </div>
            )}

            {projects.isError && (
              // D-012：读失败不等于没有项目——给错误条与重试，而不是显示「空」。
              <div
                className="rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-13 text-status-danger-fg"
                data-testid="projects-load-error"
                role="alert"
              >
                <div>{t.errNetwork}</div>
                <button
                  type="button"
                  className="btn-ghost mt-2"
                  onClick={() => void projects.refetch()}
                >
                  {t.retry}
                </button>
              </div>
            )}

            <section aria-labelledby="library-projects-title">
              <header className="library-list-heading">
                <Library size={18} aria-hidden="true" />
                <h2 id="library-projects-title">{t.projects}</h2>
                {projects.data && <span className="library-count">{visibleProjects.length}</span>}
              </header>
              <div className="library-grid">
                {visibleProjects.map((project) => {
                  const importState = project.importState ?? "ready";
                  const isImporting = importState === "importing";
                  const isFailed = importState === "failed";

                  const scenario = scenarios.data?.scenarios.find(
                    (item) => item.id === project.projectType,
                  );
                  const typeLabel = scenario
                    ? scenarioDisplayName(summaryDisplay(scenario), t)
                    : projectTypeDisplayName(project.projectType, t);
                  const taskEntry = isImporting || isFailed;
                  return (
                    <article
                      key={project.id}
                      className="library-card library-glass"
                      data-state={importState}
                    >
                      <Link
                        href={
                          taskEntry
                            ? `/p/${project.id}/tasks`
                            : `/p/${project.id}/${entryStageFor(project.projectType)}`
                        }
                        className="library-card-entry"
                      >
                        <div className="library-card-kicker">
                          <Film size={16} aria-hidden="true" />
                          <span>{typeLabel}</span>
                          <ArrowUpRight
                            size={17}
                            aria-hidden="true"
                            className="library-entry-arrow"
                          />
                        </div>
                        <h3 className="library-card-name font-display text-20 font-medium text-fg-heading">
                          {project.name}
                        </h3>
                        {taskEntry ? (
                          <div className="library-card-status">
                            {isImporting && <StateChip state="running" showSpinner />}
                            <span
                              className={
                                isFailed ? "text-status-danger-fg" : "text-status-running-fg"
                              }
                            >
                              {isFailed ? t.projectImportFailed : t.projectImporting}
                            </span>
                            <span>{t.projectImportViewTask}</span>
                          </div>
                        ) : (
                          <div className="library-card-meta">
                            <span>{projectGenreLabel(project.genre, t)}</span>
                            <span>{projectEpisodeCountLabel(project.episodeCount, t)}</span>
                          </div>
                        )}
                      </Link>
                      <div className="library-card-footer">
                        <span className="library-tech">
                          {project.videoRatio ?? DEFAULT_VIDEO_RATIO}
                          {project.imageQuality && ` · ${project.imageQuality}`}
                        </span>
                        <div className="library-card-tools">
                          {!isImporting && !isFailed && (
                            <>
                              <button
                                type="button"
                                className="library-icon-action"
                                aria-label={t.projectDuplicate}
                                title={t.projectDuplicate}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setDuplicateProject(project);
                                }}
                              >
                                <Copy size={14} />
                              </button>
                              <button
                                type="button"
                                className="library-icon-action"
                                aria-label={t.projectExportArchive}
                                title={t.projectExportArchive}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setExportProject(project);
                                }}
                              >
                                <Download size={14} />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="library-icon-action library-delete-action"
                            aria-label={t.deleteProject}
                            title={t.deleteProject}
                            onClick={(event) => {
                              event.stopPropagation();
                              openDeleteDialog(project);
                            }}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
                {projects.data?.projects.length === 0 && (
                  <div className="library-full library-glass">
                    <EmptyState
                      spec={{
                        variant: "action",
                        iconKey: "action",
                        titleKey: "projectsEmptyTitle",
                        bodyKey: "projectsEmptyBody",
                      }}
                      action={
                        <button
                          type="button"
                          className={showCreate ? "btn btn-secondary" : "btn"}
                          onClick={() => setShowCreate(true)}
                        >
                          {t.newProject}
                        </button>
                      }
                    />
                  </div>
                )}
                {/* D-012：过滤后为空不等于账号里没有项目——用户仍有项目，只是没有一条匹配搜索词。 */}
                {(projects.data?.projects.length ?? 0) > 0 && visibleProjects.length === 0 && (
                  <p
                    className="library-full library-glass empty-state-text py-12 text-center"
                    data-testid="projects-search-empty"
                  >
                    {t.projectsSearchEmpty}
                  </p>
                )}
              </div>
            </section>
            {(projects.data?.trashedProjects.length ?? 0) > 0 && (
              <section className="library-trash library-glass">
                <h2 className="library-section-title">
                  <Trash2 size={16} aria-hidden="true" />
                  {t.projectTrash}
                </h2>
                <div className="library-trash-list">
                  {projects.data?.trashedProjects.map((project) => (
                    <div key={project.id} className="library-trash-row">
                      <div className="min-w-0">
                        <div className="truncate text-14 text-fg-heading">{project.name}</div>
                        <div className="text-12 text-fg-subtle">
                          {formatDate(project.deletedAt)}
                        </div>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className="btn-ghost inline-flex items-center gap-1"
                          disabled={restoreProject.isPending}
                          onClick={() => restoreProject.mutate(project.id)}
                        >
                          <RotateCcw size={14} />
                          {t.restore}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost inline-flex items-center gap-1"
                          onClick={() => openDeleteDialog(project, "purge")}
                        >
                          <Trash2 size={14} />
                          {t.deletePermanently}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      </main>
      {deleteProject && (
        <dialog
          ref={deleteModalRef}
          aria-modal="true"
          aria-labelledby={deleteModalTitleId}
          aria-describedby={deleteModalDescriptionId}
          onCancel={(event) => {
            if (trashProject.isPending || purgeProject.isPending) event.preventDefault();
          }}
          className="fixed inset-0 z-50 !m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-[var(--mal-overlay-modal)] p-4 backdrop:bg-transparent"
        >
          <div className="library-dialog-body w-full max-w-lg rounded-xl border border-line bg-panel p-4 shadow-modal">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id={deleteModalTitleId} className="text-18 font-medium text-fg-heading">
                  {t.deleteProject}
                </h2>
                <p id={deleteModalDescriptionId} className="mt-1 text-14 text-fg-muted">
                  {t.deleteProjectConfirm}: {deleteProject.name}
                </p>
              </div>
              <button
                type="button"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full text-fg-subtle hover:bg-hover hover:text-fg-heading"
                onClick={closeDeleteDialog}
                aria-label={t.cancel}
              >
                <X size={16} />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2">
              <button
                type="button"
                className={`rounded-lg border px-3 py-2 text-left text-13 ${
                  deleteMode === "trash"
                    ? "border-accent bg-accent-soft text-fg-heading"
                    : "border-line text-fg"
                }`}
                onClick={() => setDeleteMode("trash")}
                disabled={deleteProject.deletedAt > 0}
              >
                {t.moveToTrash}
              </button>
              <button
                type="button"
                className={`rounded-lg border px-3 py-2 text-left text-13 ${
                  deleteMode === "purge"
                    ? "border-status-danger-border bg-status-danger-soft text-status-danger-fg"
                    : "border-line text-fg"
                }`}
                onClick={() => setDeleteMode("purge")}
              >
                {t.deletePermanently}
              </button>
            </div>

            <div className="mt-4 space-y-2">
              <div className="text-13 font-medium text-fg">{t.deleteMediaFiles}</div>
              {deleteMode === "trash" && (
                <div className="text-12 text-fg-subtle">{t.mediaDeleteOnPermanentHint}</div>
              )}
              {!deletePreview && !previewError && previewLoading && (
                <div className="text-13 text-fg-subtle">{t.loading}</div>
              )}
              {previewError && !deletePreview && (
                <div className="space-y-2">
                  <p
                    className="rounded-lg border border-status-warning-border bg-status-warning-soft px-3 py-2 text-13 text-status-warning-fg"
                    data-testid="delete-preview-error"
                    role="alert"
                  >
                    {t.workflowTodoUnavailable}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost px-3 py-1.5 text-12"
                    data-testid="delete-preview-retry"
                    onClick={retryDeletePreview}
                  >
                    {t.retry}
                  </button>
                </div>
              )}
              {deletePreview &&
                (
                  Object.entries(deletePreview.media) as [
                    MediaKind,
                    DeletionPreview["media"][MediaKind],
                  ][]
                )
                  .filter(([, summary]) => summary.count > 0)
                  .map(([kind, summary]) => (
                    <label
                      key={kind}
                      className="flex items-center justify-between rounded-lg border border-line px-3 py-2 text-13 text-fg"
                    >
                      <span>
                        {mediaKindLabel(t, kind)} · {summary.count} · {formatBytes(summary.bytes)}
                      </span>
                      <input
                        type="checkbox"
                        checked={selectedMediaKinds.includes(kind)}
                        onChange={() => toggleMediaKind(kind)}
                      />
                    </label>
                  ))}
              {deletePreview &&
                Object.values(deletePreview.media).every((summary) => summary.count === 0) && (
                  <div className="text-13 text-fg-subtle">{t.noProjectMediaFiles}</div>
                )}
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                ref={deleteCancelRef}
                type="button"
                className="btn btn-outline"
                onClick={closeDeleteDialog}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className={deleteMode === "purge" ? "btn-danger" : "btn"}
                data-testid="delete-submit"
                disabled={
                  !deletePreview ||
                  trashProject.isPending ||
                  purgeProject.isPending ||
                  (deleteProject.deletedAt > 0 && deleteMode === "trash")
                }
                onClick={confirmDelete}
              >
                {deleteMode === "purge" ? t.deletePermanently : t.moveToTrash}
              </button>
            </div>
          </div>
        </dialog>
      )}

      <ProjectArchiveExportDialog
        project={exportProject}
        open={Boolean(exportProject)}
        onClose={() => setExportProject(null)}
      />

      {duplicateProject && (
        <dialog
          ref={cloneDialogRef}
          aria-label={t.projectDuplicate}
          onCancel={(event) => {
            if (cloneProject.isPending) event.preventDefault();
          }}
          aria-modal="true"
          className="fixed inset-0 z-50 !m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-[var(--mal-overlay-modal)] p-4 backdrop:bg-transparent"
        >
          <div className="library-dialog-body w-full max-w-sm space-y-3 rounded-xl border border-line bg-panel p-4 shadow-modal">
            <h2 className="text-16 font-medium text-fg-heading">{t.projectDuplicate}</h2>
            <p className="text-13 text-fg-muted">
              {interpolateMessage(t.projectDuplicateConfirm ?? "Duplicate project {name}?", {
                name: duplicateProject.name,
              })}
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button
                ref={cloneCancelRef}
                type="button"
                className="btn-ghost text-13"
                disabled={cloneProject.isPending}
                onClick={() => setDuplicateProject(null)}
              >
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn text-13"
                disabled={cloneProject.isPending}
                onClick={() => cloneProject.mutate(duplicateProject)}
              >
                {t.projectDuplicate}
              </button>
            </div>
          </div>
        </dialog>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,.muvka.zip"
        className="hidden"
        onChange={handleFileSelect}
      />
    </div>
  );
}

/**
 * 给子控件套一个带标签的 `<label>`，并保证标签与控件真正关联。
 *
 * 子控件自带 `id` 就用它，否则现生成一个再通过 `cloneElement` 注入——字段不必手写 id，
 * 标签与控件的关联仍然成立。
 */
function Field({ label, children }: { label: string; children: ReactElement<{ id?: string }> }) {
  const generatedId = useId();
  const controlId = children.props.id ?? generatedId;
  return (
    <label className="block min-w-0 flex-1 space-y-1" htmlFor={controlId}>
      <span className="text-12 font-medium text-fg-muted">{label}</span>
      {cloneElement(children, { id: controlId })}
    </label>
  );
}

/** 按画幅与分辨率算输出尺寸文本；换算规则来自共享的 `calculateVideoDimensions`。 */
function formatDimensions(ratio: string, resolution: string): string {
  const dimensions = calculateVideoDimensions(ratio, resolution);
  return `${dimensions.width} x ${dimensions.height}`;
}

/**
 * 把字节数格式化成 B / KB / MB / GB，保留一位小数。
 *
 * 单位按 1024 进制（不是 1000），< 1024 时显示整数 B；只用于展示，不参与任何决策。
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 时间戳（ms，epoch）→ 当前区域设置的时间文本；回收站列表用它显示删除时间。 */
function formatDate(value: number): string {
  return new Date(value).toLocaleString();
}

/** 媒体类型 → 词典 key 的映射；key 写错时退回显示 key 本身（见 `mediaKindLabel`）。 */
const MEDIA_KIND_LABEL_KEYS: Record<MediaKind, string> = {
  image: "cat_images",
  video: "cat_videos",
  audio: "cat_audio",
};

/** 取媒体类型的本地化名称；词典里查不到就显示 key，便于看出漏配的文案。 */
function mediaKindLabel(t: Record<string, string>, kind: MediaKind): string {
  const key = MEDIA_KIND_LABEL_KEYS[kind];
  return t[key] ?? key;
}

/**
 * 项目卡副标题里的题材名：存的是题材 id（如 `urban_workplace_drama`），按当前语言取词条；
 * 没有词条（自定义或旧数据）回退原值，空值显示破折号。
 */
function projectGenreLabel(genre: string, t: Record<string, string | undefined>): string {
  if (!genre) return "—";
  return t[`genre_${genre}`] ?? genre;
}

/**
 * 页头的「新建项目」是否显示：空态下入口只保留侧栏与空态 CTA 两处（D-008，一视图一 CTA），
 * 列表尚未加载（`undefined`）时保留，避免加载期闪烁。
 */
function showHeaderNewProject(projectCount: number | undefined): boolean {
  return projectCount !== 0;
}

/** 项目卡的集数：用带占位的整句（`{count} 集`），避免「20 集数」这种数字叠单位名。 */
function projectEpisodeCountLabel(count: number, t: Record<string, string | undefined>): string {
  return interpolateMessage(t.projectsEpisodeCount ?? "{count}", { count });
}

/** 模板卡的「对象 / 节点」规模说明，三语走词条。 */
function templateGraphSizeLabel(
  objects: number,
  nodes: number,
  t: Record<string, string | undefined>,
): string {
  return interpolateMessage(t.projectsTemplateGraphSize ?? "{objects} · {nodes}", {
    objects,
    nodes,
  });
}

/**
 * 页面组件的导出形态。
 *
 * `Object.assign` 把 `getProjectCreateDefaults` 与两个纯展示判定挂在页面上，同目录的 `page.test.ts`
 * 据此直接断言默认值、题材名与空态入口规则，不必渲染组件。
 */
export default Object.assign(ProjectsPage, {
  getProjectCreateDefaults,
  projectGenreLabel,
  showHeaderNewProject,
  projectEpisodeCountLabel,
  templateGraphSizeLabel,
});
