"use client";

/**
 * 创作首页（`/`）的外壳：响应式导航、手机上的历史记录与资产抽屉，以及会话列表与中央工作区的取数接线。
 *
 * UI owner：本文件是首页外壳的 owner，管布局骨架、抽屉互斥、react-query 数据与生成流订阅。
 * 中央工作区、左栏会话列表、右侧资产检查器分别归 `CreationWorkspace`、`CreationSessionRail`、
 * `CreationAssetInspector`，这里只按 D-012 的组件树传 props；`children` 与 `inspector` 两个插槽
 * 留给调用方覆盖默认组合。
 *
 * 数据通道：query key 的 owner 在这里——`creationThreads`、`creationModelCatalog`、
 * `creationTimeline`、`creationAssets`、`creationRecords`、`creationSpaceAssets`，外加共享的
 * 当前用户（`currentUserQueryOptions`）与项目摘要（`projectSummariesQueryOptions`）。会话列表与
 * 改名/收藏/删除直接走 `lib/api` 的 `api()`（拉列表的地址由 `sessionRailModel` 拼），其余取数实现
 * 都在 `lib/client/creationHomeClient.ts`。进行中的请求另外开流：`getGenerationStreamClient` 按
 * request id 订阅 `/api/generations/[requestId]/stream`，事件到达即失效时间线缓存；流没连上时用
 * 2500ms 轮询兜底（只在存在 `accepted`/`queued`/`running` 请求时开）。
 *
 * 状态：身份取数失败渲染整页 `ErrorPage`；未登录跳 `/login`，不渲染首页。会话、记录、资产列表的
 * loading / empty / error 由各子组件显示；提交、上传、归档、流连接各有 pending 标记。没有单独的
 * 权限拒绝状态——项目权限由服务端按请求判定，无权项目在架子上显示为禁用卡片。
 *
 * 布局：运行时恒用桌面档，视口缩窄只让 1440px 画布超出并由页面横向滚动，不重排侧栏或生成区。
 * `initialTier` 只用于静态测试与 SSR 几何夹具；生产布局不根据 `window.innerWidth` 切档。
 * 资产检查器仍为覆盖式滑出；测试夹具中的抽屉分支打开时，焦点移入面板、背景 inert、关闭后焦点回触发点。
 *
 * 动画：本文件不定义动画；常驻过渡与 `prefers-reduced-motion` 降级都在 `creationHome.css`。
 *
 * 不变量：被 `apps/web/src/components/home/CreationHomeShell.test.tsx` 按源码文本扫描——它要求
 * 源码里保留反馈发布（`useFeedbackStore.getState().notify`、`notifyHomeOperationError`）、
 * `<ErrorPage` 与焦点管理那几处接线，并断言上一版页面级错误横幅的三个字面量（横幅变量名、旧按钮
 * 配色类名、旧英文提示）不得再出现；改注释时不要把这些字面量带回来。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-001、D-002、D-005、D-010～D-012）
 */

import "./creationHome.css";

import { ConnectionStatusLight } from "@/components/ConnectionStatusLight";
import { ErrorPage } from "@/components/ErrorPage";
import { GenerationComposer } from "@/components/generation/GenerationComposer";
import {
  type VideoComposerRoute,
  addReferences,
  applyFamily,
  applyVideoComposerRoute,
  capabilityForRecipe,
  modesForModality,
  recommendedRecipe,
  reconcileWithCatalog,
} from "@/components/generation/creationCatalogModel";
import {
  type ComposerReferenceOption,
  initialGenerationRecipe,
  isPristineDraft,
  withRecipeInputs,
} from "@/components/generation/creationComposerModel";
import { AccountDock, AccountSettingsHost } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { StudioMark } from "@/components/shell/StudioMark";
import { StudioBackdropControl } from "@/components/shell/StudioMotion";
import { useSidebarSlot } from "@/components/shell/sidebarCollapse";
import { api } from "@/lib/api";
import { type StreamState, getGenerationStreamClient } from "@/lib/client/creationGenerationStream";
import {
  type CreationRequestSummaryRow,
  type GenerationRecordRow,
  type GenerationValidateResult,
  type MediaArchivePreview,
  candidateDownloadFilename,
  commitMediaArchive,
  createCreationThread,
  deleteGenerationOutput,
  fetchCreationModelCatalog,
  fetchCreationRecords,
  fetchCreationTimelineRequests,
  isUploadedVersion,
  listCreationAssets,
  polishPromptText,
  previewMediaArchive,
  removePrivateCreationAsset,
  submitGeneration,
  triggerMediaVersionDownload,
  uploadCreationAssets,
  validateGenerationDraft,
} from "@/lib/client/creationHomeClient";
import { clearCurrentUserCache, currentUserQueryOptions } from "@/lib/client/currentUser";
import { type DeriveOperation, createDerivation } from "@/lib/client/generationDeriveClient";
import { projectSummariesQueryOptions, projectTypeDisplayName } from "@/lib/client/projects";
import { taskSubmissionErrorMessage } from "@/lib/client/taskSubmission";
import { visibleCreationCatalog } from "@/lib/creationModelCatalog";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import type { FeedbackHandle } from "@/lib/feedback/types";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type {
  CreationScopeSelection,
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
} from "@muvka/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clapperboard, FolderKanban, Images, Layers3, PanelLeft, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AssetPicker } from "./AssetPicker";
import { CreationAssetInspector } from "./CreationAssetInspector";
import { CreationScopeShelf } from "./CreationScopeShelf";
import {
  CreationSessionPrimaryAction,
  CreationSessionRail,
  CreationSessionSearch,
} from "./CreationSessionRail";
import {
  type CreationRecordFilter,
  CreationSpace,
  type CreationSpaceDraft,
  type CreationSpaceTab,
} from "./CreationSpace";
import { CreationTimeline } from "./CreationTimeline";
import { CreationWorkspace } from "./CreationWorkspace";
import {
  type AssetPickerItem,
  type AssetPickerTab,
  type PickerProject,
  appendPickerSelection,
  inferReferenceRole,
  mergeAssetPage,
  pickerAssetsUrl,
  pickerSelectionsFromRecipe,
  toComposerReferenceOption,
} from "./assetPickerModel";
import { findAssetVersionById } from "./creationAssetInspectorModel";
import {
  NEW_SESSION_DRAFT,
  isMeaningfulDraft,
  listDrafts,
  readDraft,
  removeDraft,
  saveDraft,
} from "./creationDraftStore";
import type { ScopeShelfProject } from "./creationScopeShelfModel";
import type { TimelineOutputView, TimelineRequestView } from "./creationTimelineModel";
import {
  appendTimelinePage,
  hasActiveTimelineRequest,
  timelineRequestViewModels,
} from "./creationTimelineModel";
import {
  type GenerationSubmissionIntent,
  clearSubmissionIntent,
  readSubmissionIntent,
  saveSubmissionIntent,
  submissionIntentKey,
} from "./generationSubmissionIntent";
import {
  type DrawerId,
  type DrawerState,
  appendSessionPage,
  readLastOpenedThreadId,
  resolveExclusiveDrawer,
  restorableThreadId,
  sessionThreadsUrl,
  visibleSessions,
  writeLastOpenedThreadId,
} from "./sessionRailModel";
import {
  type ViewportTier,
  hasRailToggle,
  resolveInspectorMode,
  resolveRailMode,
  useViewportTier,
} from "./viewportModel";

/**
 * `GET /api/creation/threads` DTO 里左栏用到的那几个字段（T026）。
 *
 * 与 `sessionRailModel` 的 `SessionRailItem` 同口径，两处改动要同步。
 */
interface CreationThreadSummary {
  /** 会话 id；与 `lastSubmittedAt` 一起构成 D-005 的稳定排序键。 */
  id: string;
  /** 展示标题；用户改过名之后不再被自动标题覆盖。 */
  title: string;
  /** 会话作用域；首次提交落库后不可变（D-004）。 */
  scopeKind: "private" | "project";
  /** 项目会话的项目 id；私人会话为 null。 */
  projectId: string | null;
  /** 最近一次有效提交时间，epoch 毫秒；排序主键。 */
  lastSubmittedAt: number;
  /** 软删时间，epoch 毫秒；0 表示未删，软删行由 `visibleSessions` 在展示层丢掉（D-015）。 */
  deletedAt: number;
  /** 是否收藏；只影响左栏行的书签状态。 */
  favorite: boolean;
}

/** 会话列表的 query key 前缀；失效整族列表（含各搜索词）时只用它。 */
const THREADS_QUERY_KEY = "creationThreads";

/**
 * F-019/D-009：跨区操作错误发到共享的 Feedback owner（项目页用的是同一个 store），不用页面局部
 * 横幅。`mergeKey` 让同一种操作的重复失败合成一条提示，而不是叠一摞；字段级能力冲突
 * （`submitConflicts`）仍留在 composer 里显示，不走这里。消息为空时退回 `mergeKey`，维持 store
 * 对「消息非空」的要求。
 */
export function notifyHomeOperationError(message: string, mergeKey: string): void {
  useFeedbackStore.getState().notify({
    tone: "error",
    message: message.trim() || mergeKey,
    mergeKey,
  });
}

/** 提交失败的三档，与 `generationComposer*` 三条文案一一对应。 */
export type SubmitErrorKind = "failed" | "idempotency" | "workflow_missing";

/**
 * 档位 → 文案。放在模块级而不是组件里，是因为提交回调与草稿载入都要用同一份映射，
 * 且三档必须一起改，散在两处迟早漂移。
 */
const SUBMIT_ERROR_TEXT: Record<SubmitErrorKind, (t: Dict) => string> = {
  failed: (t) => t.generationComposerSubmitFailed,
  idempotency: (t) => t.generationComposerIdempotencyConflict,
  workflow_missing: (t) => t.generationComposerWorkflowMissing,
};

/**
 * 上传单文件拒绝码的本地化名目；码表见上传路由的 `UploadResultError`。
 *
 * 未知的码原样返回，保证服务端新增拒绝原因时界面至少显示稳定码而不是空白。
 */
function uploadRejectionReason(error: string, t: Dict): string {
  switch (error) {
    case "unsupported_mime":
      return t.creationHomeUploadReasonUnsupportedMime;
    case "file_too_large":
      return t.creationHomeUploadReasonFileTooLarge;
    case "spoofed_mime":
      return t.creationHomeUploadReasonSpoofedMime;
    case "invalid_filename":
      return t.creationHomeUploadReasonInvalidFilename;
    case "storage_error":
      return t.creationHomeUploadReasonStorageError;
    default:
      return error;
  }
}

/** 左栏品牌位：展开时显示产品名，收成图标列时显示 logo 字符。 */
function HomeRailBrand() {
  const { t } = useI18n();
  const { collapsed } = useSidebarSlot();
  if (collapsed) {
    return (
      <Link href="/" className="rail-logo-mark" aria-label={t.appName} title={t.appName}>
        <StudioMark />
      </Link>
    );
  }
  return (
    <Link href="/" className="rail-brand-name font-display">
      <StudioMark />
      {t.appName}
    </Link>
  );
}

/**
 * 左栏的主操作：新建会话在前，项目入口紧随其后——都放在品牌行之外，折叠开关挤不到它。
 */
function HomeRailActions({ onNewThread }: { onNewThread: () => void }) {
  const { t } = useI18n();
  const { collapsed } = useSidebarSlot();
  return (
    <div className="rail-actions">
      <CreationSessionPrimaryAction onNewThread={onNewThread} pending={false} />
      <Link
        href="/projects"
        className={`rail-secondary ${collapsed ? "justify-center px-0" : ""}`}
        aria-label={t.projects}
        title={t.projects}
      >
        <FolderKanban size={15} aria-hidden="true" />
        <span data-rail-collapsible>{t.projects}</span>
      </Link>
    </div>
  );
}

/**
 * 首页外壳：渲染顶栏、左栏会话列表、中央工作区与右侧检查器，并持有它们的共享状态。
 *
 * 由 `app/page.tsx` 挂在 `/` 上。首帧的档位与活动会话可用 `initialTier` / `initialActiveThreadId`
 * 注入，供 SSR 与静态渲染复现；挂载后组件是唯一状态所有者，列表与时间线内容始终以服务端为准。
 * `children` 与 `inspector` 是中央槽与检查器槽，传了就覆盖默认组合。
 */
export function CreationHomeShell({
  children,
  inspector,
  initialTier,
  initialActiveThreadId,
  onThreadSelect,
}: {
  /** 中央工作区插槽（`CreationWorkspace` 的 owner，T-E06-F02-032）；传了就覆盖默认接线。 */
  children?: ReactNode;
  /** 右侧资产检查器插槽（`CreationAssetInspector` 的 owner，T-E06-F07-037）；缺省时下面按 D-012 组合默认检查器与资产选择器。 */
  inspector?: ReactNode;
  /** 静态渲染可指定首屏档位，正常使用时随视口变化。 */
  initialTier?: ViewportTier;
  /**
   * 活动会话 id（SSR / 静态测试用）。与 `initialTier` 同一约定：给了就用它做内部状态的初值，
   * 首屏即是对应的工作区视图，不必等点击或恢复 effect 生效；挂载后组件仍是唯一状态所有者。
   */
  initialActiveThreadId?: string | null;
  /**
   * 从左栏选中会话或提交成功后的回调。不管有没有传，外壳都会更新自己的内部状态——
   * 回调只让父级旁观选中事件，不接管状态。
   */
  onThreadSelect?: (threadId: string) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const measuredTier = useViewportTier(initialTier);
  const tier = initialTier ?? measuredTier;

  const [searchQuery, setSearchQuery] = useState("");
  const [restoredForUser, setRestoredForUser] = useState<string | null>(null);
  const [drawers, setDrawers] = useState<DrawerState>({ historyOpen: false, assetsOpen: false });
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null);
  const openDrawer = useCallback((drawer: DrawerId, open: boolean) => {
    if (open) lastDrawerTriggerRef.current = document.activeElement as HTMLElement | null;
    setDrawers((current) => resolveExclusiveDrawer(current, drawer, open));
  }, []);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(
    initialActiveThreadId !== undefined ? initialActiveThreadId : null,
  );

  // ── 中央工作区草稿状态（T-E06-F02-032 / T-E06-F03-033）──────────────────────
  // D-002 第 1 条：空态草稿默认私人作用域、视频模态；目录到手后 `freshDraft` 会换成推荐值。
  /** 当前草稿配方；composer 完全受控于它，提交后由 `nextTurnDraft` 算出下一轮。 */
  const [draftRecipe, setDraftRecipe] = useState<GenerationRecipe>(() => initialGenerationRecipe());
  /** 草稿的保存作用域；未提交会话里可改，首次提交后由服务端锁定（D-004）。 */
  const [draftScope, setDraftScope] = useState<CreationScopeSelection>({ kind: "private" });
  /** 最近一次远端校验结果；null = 还没答（含请求失败），不是「校验通过」。 */
  const [validateResult, setValidateResult] = useState<GenerationValidateResult | null>(null);
  /** 服务端返回的字段级能力冲突；与本地校验结果一起交给 composer 高亮。 */
  const [submitConflicts, setSubmitConflicts] = useState<GenerationCapabilityConflict[]>([]);
  /** 提交请求在飞；composer 据此禁用提交。 */
  const [submitPending, setSubmitPending] = useState(false);
  const submitInFlightRef = useRef(false);
  const submissionIntentsRef = useRef(new Map<string, GenerationSubmissionIntent>());
  const draftContextEpochRef = useRef(0);
  useEffect(() => {
    const intents = submissionIntentsRef.current;
    return () => {
      // 保留 storage 中未确认的意图供新实例恢复，旧实例停止写入或切换上下文。
      draftContextEpochRef.current += 1;
      intents.clear();
    };
  }, []);
  /**
   * 当前那条提交失败提示的句柄。`error` 档在 `feedbackStore` 里 `dismissAt === null`（不自动消失，
   * 要用户自己关），所以必须自己收尾：下一次提交开始、或切会话载入草稿时关掉上一条。否则失败一次
   * 之后再提交成功，那条红提示会一直挂在右下角，读起来像这次也失败了。
   */
  const submitErrorRef = useRef<FeedbackHandle | null>(null);
  /** 关掉当前的提交失败提示（没有就 no-op）。 */
  const clearSubmitError = useCallback(() => {
    submitErrorRef.current?.dismiss();
    submitErrorRef.current = null;
  }, []);
  /**
   * 把一次提交失败发到共享反馈栈的右下角，并同步播报一次。
   *
   * 提示原本是 composer 里的行内 `<p role="alert">`，`role="alert"` 隐含 assertive 播报；换成 toast
   * 后 toast 本体不在 live region 里，所以这里显式补一次断言式播报，不把原有的朗读能力丢掉
   * （设计 D-008/D-009：屏幕阅读器经播报区感知状态，不依赖看到反馈条本身）。
   *
   * 刻意不给 `mergeKey`：每次提交开始都会 `clearSubmitError()` 关掉上一条（等价于原来的
   * `setSubmitError(null)`），所以不存在「同一种失败叠成两条」的情形，给键反而是一份永远不会生效的
   * 配置——而 `feedbackStore` 合并同键条目时只累加 `count`、**不更新 `message`**，一旦哪天有人去掉
   * 那句清理，共用键就会把「工作流丢失」合进上一条「提交失败」里，留下一条文案对不上这次失败的提示。
   */
  const reportSubmitError = useCallback(
    (kind: SubmitErrorKind) => {
      const message = SUBMIT_ERROR_TEXT[kind](t);
      submitErrorRef.current = useFeedbackStore.getState().notify({
        tone: "error",
        message,
      });
      useStatusAnnouncerStore.getState().announce(message, "assertive");
    },
    [t],
  );

  // ── 资产选择器 / 检查器状态（T-E06-F06-036 / T-E06-F08-038）─────────────────
  /** 选择器当前标签；项目标签要等目标项目选定后才开始取数（见 `canFetchAssets`）。 */
  const [pickerTab, setPickerTab] = useState<AssetPickerTab>("private");
  /** 选择器/归档的目标项目；null = 还没选，项目标签下不发请求。 */
  const [pickerProjectId, setPickerProjectId] = useState<string | null>(null);
  /** 检查器正在看的媒体版本 id；null = 没选中，检查器显示空态。 */
  const [inspectorVersionId, setInspectorVersionId] = useState<string | null>(null);
  /** 归档预览/提交的目标项目 id；换检查目标时清空，归档流程从头开始。 */
  const [archiveProjectId, setArchiveProjectId] = useState<string | null>(null);
  /** C-008 归档计划；null = 还没预览或已提交完。 */
  const [archivePreview, setArchivePreview] = useState<MediaArchivePreview | null>(null);
  /** 归档预览或提交在飞；两者共用一个标记，检查器据此禁用按钮。 */
  const [archivePending, setArchivePending] = useState(false);
  /** 归档失败标记；true 时检查器显示失败，重试会先清掉它。 */
  const [archiveError, setArchiveError] = useState(false);
  // F-015/F-019：上传的传输状态，composer 的内联上传入口与资产抽屉共用；失败经共享的
  // Feedback owner 上报，不用页面局部横幅。
  const [uploadPending, setUploadPending] = useState(false);
  /** 生成流客户端的聚合连接状态；只在订阅生效期间有意义（没订阅时恒为 `disconnected`）。 */
  const [generationStreamState, setGenerationStreamState] = useState<StreamState>("disconnected");

  // ── 我的空间（私人创作区）的视图状态 ────────────────────────────────────────
  /** 中央区显示工作区还是我的空间；调用方塞了 `children` 时我的空间不可达（见 `spaceVisible`）。 */
  const [centerView, setCenterView] = useState<"workspace" | "space">("workspace");
  /** 我的空间里的标签：记录 / 私人资产 / 草稿；各标签的查询只在选中时启用。 */
  const [spaceTab, setSpaceTab] = useState<CreationSpaceTab>("records");
  /** 记录的状态过滤；与关键词一起进 query key，换过滤器就换一份缓存。 */
  const [recordFilter, setRecordFilter] = useState<CreationRecordFilter>("all");
  /** 记录搜索框的即时值；请求用的是下面的延迟值，打字不阻塞渲染。 */
  const [recordQuery, setRecordQuery] = useState("");
  const deferredRecordQuery = useDeferredValue(recordQuery);

  /** 当前用户；`user` 为空即未登录，取数失败走渲染分支里的整页错误状态。 */
  const me = useQuery(currentUserQueryOptions());

  // 模型目录（2026-09-24）：composer 的选项和默认值都来自提交 API 实际解析用的那份注册表，
  // 见 lib/server/creationGenerationRegistry.ts。
  const catalogQuery = useQuery({
    queryKey: ["creationModelCatalog"],
    queryFn: fetchCreationModelCatalog,
    enabled: !!me.data?.user,
    staleTime: 60_000,
  });
  /** 「上次打开的会话」持久化键所属的用户（刷新恢复，D-005）；未登录时为 null，恢复逻辑整体跳过。 */
  const meUserId = me.data?.user?.id ?? null;

  // 与旧的 `/` 入口同一约定：未登录的访客直接去登录页，而不是盯着一堆注定失败的查询。
  useEffect(() => {
    if (me.data && !me.data.user) {
      router.push("/login");
    }
  }, [me.data, router]);

  // 会话列表按搜索词分页；搜到一半的词也进 query key，每个搜索词各有一份缓存。
  const threadsQuery = useInfiniteQuery({
    queryKey: [THREADS_QUERY_KEY, searchQuery],
    queryFn: ({ pageParam }) =>
      api<{ items: CreationThreadSummary[]; nextCursor: string | null }>(
        sessionThreadsUrl({ cursor: pageParam || null, query: searchQuery }),
      ),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: !!me.data?.user,
  });

  /** 已加载的会话按页合并；`appendSessionPage` 按 id 去重，重复或过期的分页响应不会渲染出两行。 */
  const threadItems = useMemo(
    () =>
      (threadsQuery.data?.pages ?? []).reduce<CreationThreadSummary[]>(
        (merged, page) => appendSessionPage(merged, page.items),
        [],
      ),
    [threadsQuery.data],
  );

  /** 左栏实际渲染的行：软删行不显示，搜索按标题做大小写不敏感匹配，顺序固定为 `lastSubmittedAt,id` 降序。 */
  const railItems = useMemo(
    () => visibleSessions(threadItems, searchQuery),
    [threadItems, searchQuery],
  );

  // ── 刷新恢复（D-002/D-005，2026-09-12 浏览器实测修复）───────────────────────
  // 上次打开的会话 id 按用户持久化；启动时会话列表加载完、且列表里确实还有这条会话，才恢复。
  // 恢复的真相是服务端列表——storage 里只有 thread id，请求内容永远重新从 API 取。
  //
  // 这里刻意不用一次性的 `restoreAttemptedRef` 守卫：早先的守卫在恢复成功之前就把标志置真，
  // 遇到 `threadItems` 还没加载出目标会话时会永久跳过——例如 SSR hydration 的首批数据里没有
  // 该会话，或它落在后面的游标页。去掉守卫后，effect 会在依赖变化时自然重试，直到恢复成功；
  // 下面的 `if (activeThreadId)` 守卫保证恢复过的会话不会被覆盖。
  useEffect(() => {
    if (!meUserId || typeof window === "undefined") return;
    if (activeThreadId) {
      setRestoredForUser(meUserId);
      return;
    }
    const stored = readLastOpenedThreadId(window.localStorage, meUserId);
    if (stored && threadsQuery.isPending) return;
    const restorable = restorableThreadId(stored, threadItems);
    if (restorable) {
      setActiveThreadId(restorable);
      loadDraftRef.current(restorable);
    } else if (restoredForUser !== meUserId) {
      // 没有会话可恢复：把没发出去的新会话草稿带回来。
      loadDraftRef.current(null);
    }
    setRestoredForUser(meUserId);
  }, [meUserId, threadsQuery.isPending, threadItems, activeThreadId, restoredForUser]);

  // 换会话就记一次；写入失败静默（隐私模式、配额），恢复只是尽力而为。
  useEffect(() => {
    if (!meUserId || !activeThreadId || typeof window === "undefined") return;
    writeLastOpenedThreadId(window.localStorage, meUserId, activeThreadId);
  }, [meUserId, activeThreadId]);

  // 用目录里的推荐合法默认值启动空草稿——用户第一次发送之前不必自己挑模型和规格。
  // 只有「没被碰过且策略是 auto」的草稿才整体换成推荐值；其余只与目录对齐（去掉目录里已经没有的
  // 选项），不覆盖用户选过的东西。
  useEffect(() => {
    if (!catalogQuery.data || catalogQuery.data.length === 0) return;
    const models = catalogQuery.data;
    setDraftRecipe((current) =>
      isPristineDraft(current) && current.selection.policy === "auto"
        ? recommendedRecipe(models, current.modality, current)
        : reconcileWithCatalog(models, current),
    );
  }, [catalogQuery.data]);

  // D-003 货架卡片：最近项目；回收站里的行既不进架子，也不进检查器的项目下拉。
  const projectsQuery = useQuery({
    ...projectSummariesQueryOptions(),
    enabled: !!me.data?.user,
  });

  /** 货架与检查器共用的项目行：剔掉回收站（`deletedAt !== 0`），再把字段换成卡片形状。 */
  const scopeProjects = useMemo<ScopeShelfProject[]>(
    () =>
      (projectsQuery.data?.projects ?? [])
        .filter((row) => row.deletedAt === 0)
        .map((row) => ({
          id: row.id,
          name: row.name,
          // 原始场景 id：卡片用它本地化场景名，也用它解析「进入项目」路由（注册表是唯一 owner）。
          projectType: row.projectType,
          // 本地化场景名归 T-E06-F09-039；这里传原始类型。
          sceneLabel: projectTypeDisplayName(row.projectType, t),
          // 最近活动时间沿用项目行的 `updatedAt`，epoch 毫秒；卡片只显示日期部分。
          latestActivityAt: row.updatedAt,
          // 摘要里列出的项目一律标可访问；真正的权限判定在服务端每次取资产时做（D-004 统一 404）。
          accessible: true,
        })),
    [projectsQuery.data, t],
  );

  // T036：选择器/检查器只要 id + 名字，权限同样在服务端判。
  const pickerProjects = useMemo<PickerProject[]>(
    () => scopeProjects.map((project) => ({ id: project.id, name: project.name })),
    [scopeProjects],
  );

  // ── 选择器用的 C-007 资产页（T-E06-F06-036）────────────────────────────────
  // 2026-09-25：抽屉选择器只列私人资产/项目资产——上传标签与本会话标签都去掉了（上传在 composer
  // 的入口里，本会话产物流在时间线上）；项目标签要等作用域参数齐了才取数。
  const pickerUrl = pickerAssetsUrl(pickerTab, { projectId: pickerProjectId });
  const canFetchAssets = !!me.data?.user && pickerUrl !== null;
  const assetsQuery = useInfiniteQuery({
    queryKey: ["creationAssets", pickerTab, pickerProjectId],
    queryFn: ({ pageParam }) =>
      listCreationAssets({
        tab: pickerTab,
        projectId: pickerProjectId,
        cursor: pageParam || null,
      }),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: canFetchAssets,
  });

  /** 移出私人资产只结束 private membership；项目副本、已选自有引用和底层媒体都保留。 */
  const removePrivateAsset = useMutation({
    mutationFn: removePrivateCreationAsset,
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["creationAssets"] }),
        queryClient.invalidateQueries({ queryKey: ["creationSpaceAssets"] }),
      ]);
    },
    onError: () => notifyHomeOperationError(t.assetPickerRemoveFailed, "private-asset-remove"),
  });

  /** 已加载的资产页合并成选择器条目；`mergeAssetPage` 按版本去重。 */
  const pickerItems = useMemo<AssetPickerItem[]>(
    () =>
      (assetsQuery.data?.pages ?? []).reduce<AssetPickerItem[]>(
        (merged, page) => mergeAssetPage(merged, page.items ?? []),
        [],
      ),
    [assetsQuery.data],
  );
  // The @ menu and the picker read the SAME loaded page (20260926 fix): the
  // composer previously received no `referenceOptions` at all, so the toolbar
  // @ menu always claimed 还没有可引用的素材 even with a full private library.
  const referenceOptions = useMemo(() => pickerItems.map(toComposerReferenceOption), [pickerItems]);

  /** 检查器正在看的那个版本，从已加载的资产页里解析；落在页外时返回 null（尚未加载，不是出错）。 */
  const inspectorVersion = useMemo(
    () => findAssetVersionById(pickerItems, inspectorVersionId),
    [pickerItems, inspectorVersionId],
  );

  /** 草稿引用对应的选择器选中键，用来在选择器里回显「已加入」。 */
  const pickerSelectedKeys = useMemo(
    () => pickerSelectionsFromRecipe(draftRecipe.inputs),
    [draftRecipe],
  );

  // ── 时间线用的 C-003 请求摘要（T-E06-F07-037）───────────────────────────────
  // 每一行都已经带好自己的 `outputs`（服务端 join，2026-09-13 接本地 ComfyUI 时改的），所以视图模型
  // 直接从取回的行构建。进行中的请求不会一直停在旧数据上：下面的 SSE 订阅按 request id 失效时间线，
  // 流没连上时用 2500ms 轮询兜底（见 `refetchInterval`）——两者都只负责「有变化就重取」，正文以数据库为准。
  const timelineQuery = useInfiniteQuery({
    queryKey: ["creationTimeline", activeThreadId],
    queryFn: ({ pageParam }) => {
      if (!activeThreadId) throw new Error("timeline_requires_thread");
      return fetchCreationTimelineRequests(activeThreadId, pageParam || null);
    },
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.requests.nextCursor ?? undefined,
    enabled: !!me.data?.user && !!activeThreadId,
    refetchInterval: (query) => {
      const firstPage = query.state.data?.pages[0];
      return firstPage &&
        hasActiveTimelineRequest(firstPage.requests.items) &&
        generationStreamState !== "connected"
        ? 2500
        : false;
    },
  });

  /** 删除候选后刷新时间线与空间记录，墓碑由视图 owner 过滤；文件仍由 GC 回收。 */
  const deleteOutput = useMutation({
    mutationFn: deleteGenerationOutput,
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["creationTimeline"] }),
        queryClient.invalidateQueries({ queryKey: ["creationRecords"] }),
      ]),
    onError: (err) =>
      notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "candidate-delete"),
  });

  /** 分页合并后的请求摘要行，视图模型直接从它构建。 */
  const timelineRows = useMemo<CreationRequestSummaryRow[]>(
    () =>
      (timelineQuery.data?.pages ?? []).reduce<CreationRequestSummaryRow[]>(
        (merged, page) => appendTimelinePage(merged, page.requests.items),
        [],
      ),
    [timelineQuery.data],
  );

  const timelineRequests = useMemo(() => timelineRequestViewModels(timelineRows), [timelineRows]);
  /**
   * 还在推进的请求 id（`accepted`/`queued`/`running`），排序后用 `\0` 拼成一个字符串当订阅
   * effect 的依赖——顺序不同的同一批 id 不会触发重复订阅与退订。
   */
  const activeGenerationRequestKey = useMemo(
    () =>
      timelineRequests
        .filter((request) => ["accepted", "queued", "running"].includes(request.state))
        .map((request) => request.id)
        .sort()
        .join("\0"),
    [timelineRequests],
  );

  // 只订阅还在推进的请求；没有活动请求就全部退订，聚合状态回 `disconnected`，时间线的轮询也随之停。
  // 身份过期事件在这里收口：清掉缓存并回登录页，不让旧账号的数据留在界面上。
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const activeIds = activeGenerationRequestKey ? activeGenerationRequestKey.split("\0") : [];
    if (activeIds.length === 0) {
      setGenerationStreamState("disconnected");
      return;
    }
    const stream = getGenerationStreamClient(queryClient);
    const removeStateListener = stream.onStateChange(setGenerationStreamState);
    const removeIdentityListener = stream.onIdentityExpired(() => {
      clearCurrentUserCache(queryClient);
      queryClient.clear();
      router.replace("/login");
    });
    for (const requestId of activeIds) stream.subscribe(requestId);
    setGenerationStreamState(stream.state);
    return () => {
      removeStateListener();
      removeIdentityListener();
      for (const requestId of activeIds) stream.unsubscribe(requestId);
    };
  }, [activeGenerationRequestKey, queryClient, router]);

  // D-004：已提交会话不可变的作用域，从会话列表 DTO 推导，供只读 chip 用。
  const activeThread = useMemo(
    () => threadItems.find((item) => item.id === activeThreadId) ?? null,
    [threadItems, activeThreadId],
  );
  /** 活动会话的作用域；列表里还没有这条会话时为 null。项目会话缺 `projectId` 按私人处理（畸形数据不渲染成空 chip）。 */
  const activeScope: CreationScopeSelection | null = activeThread
    ? activeThread.scopeKind === "project" && activeThread.projectId
      ? { kind: "project", projectId: activeThread.projectId }
      : { kind: "private" }
    : null;

  /** 失效整个会话列表族（含各搜索词）；改名、收藏、删除、提交后都走它。 */
  const invalidateThreads = useCallback(
    () => queryClient.invalidateQueries({ queryKey: [THREADS_QUERY_KEY] }),
    [queryClient],
  );

  /**
   * 20260912 浏览器实测修复: THE one switch-to-session path — the rail's
   * session click and the first submission both go through `openThread`, so
   * "open an existing session" and "land on the timeline after submit" can
   * never drift apart (D-005). Opening a session also retracts the history
   * drawer (tablet/mobile tap-select).
   *
   * Root cause / wiring chain (20260912):
   * 1. CreationSessionRail renders items; clicking a session calls
   *    props.onSelectThread(item.id)
   * 2. Shell passes onSelectThread={openThread} to the rail
   * 3. openThread(threadId) calls setActiveThreadId(threadId) and closes
   *    any open drawer
   * 4. The workspace component (CreationWorkspace) receives the new
   *    activeThreadId via props and calls resolveWorkspaceView("ready",
   *    activeThreadId) which returns "timeline" when activeThreadId is
   *    truthy, causing the timeline view (not the hero) to render.
   *
   * The onThreadSelect callback lets parent components observe the
   * thread-selection event without intercepting it; internal state is
   * always updated regardless.
   */
  // 20260926 可见性规则: the composer only ever sees ENABLED connections —
  // the API still reports every registry family with its availability, the
  // shell strips the disabled ones here so the dropdown, the boot defaults,
  // the reconcile path and the capability projection all agree.
  /** 新草稿的初值取目录推荐；目录还没到手时退回内置默认配方。 */
  const catalogModels = useMemo(
    () => (catalogQuery.data ? visibleCreationCatalog(catalogQuery.data) : undefined),
    [catalogQuery.data],
  );
  const freshDraft = useCallback(
    (modality: GenerationRecipe["modality"] = "video", base?: GenerationRecipe) =>
      catalogModels && catalogModels.length > 0
        ? recommendedRecipe(catalogModels, modality, base)
        : initialGenerationRecipe(modality),
    [catalogModels],
  );

  // ── 草稿系统（creationDraftStore.ts）────────────────────────────────────────
  // 当前草稿自动存进它所属的槽位；每次切上下文都先 flush 当前槽位、再载入目标槽位，
  // 这样一个会话里敲的 prompt 不会漏进另一个会话，也不会丢东西。
  const [draftsVersion, setDraftsVersion] = useState(0);
  const liveDraftRef = useRef({
    userId: meUserId,
    threadId: activeThreadId,
    recipe: draftRecipe,
    scope: draftScope,
  });
  // 每次渲染都同步一次：flushDraft / loadDraft 经 ref 读到最新三元组，不必把回调绑死在旧闭包上。
  liveDraftRef.current = {
    userId: meUserId,
    threadId: activeThreadId,
    recipe: draftRecipe,
    scope: draftScope,
  };
  /** SSR 与首帧没有 `window`，此时为 undefined，草稿读写整体降级成「不落盘」。 */
  const draftStorage = typeof window === "undefined" ? undefined : window.localStorage;

  /** 立刻把当前草稿写回它的槽位（切会话、提交、新建会话之前调用）；未登录时不动。 */
  const flushDraft = useCallback(() => {
    if (!meUserId) return;
    const live = liveDraftRef.current;
    saveDraft(draftStorage, meUserId, live.threadId, live.recipe, live.scope);
    setDraftsVersion((version) => version + 1);
  }, [meUserId, draftStorage]);

  /**
   * 载入目标槽位的草稿；`threadId` 为 null 表示未提交的新会话槽位。
   *
   * 有存稿就用存稿（先与目录对齐，目录没到手时原样使用），没有就退回当前模态的推荐初值。
   * 只有新会话槽位会连作用域一起恢复——已提交会话的作用域不可变（D-004），不拿草稿覆盖它。
   * 每次载入都清掉校验结果、能力冲突与提交错误，免得上一个会话的报错串到新会话。
   */
  const loadDraft = useCallback(
    (threadId: string | null) => {
      const stored = meUserId ? readDraft(draftStorage, meUserId, threadId) : null;
      if (stored) {
        setDraftRecipe(
          catalogModels && catalogModels.length > 0
            ? reconcileWithCatalog(catalogModels, stored.recipe)
            : stored.recipe,
        );
        if (!threadId) setDraftScope(stored.scope);
      } else {
        setDraftRecipe(freshDraft(liveDraftRef.current.recipe.modality));
        if (!threadId) setDraftScope({ kind: "private" });
      }
      setValidateResult(null);
      setSubmitConflicts([]);
      clearSubmitError();
    },
    [meUserId, draftStorage, catalogModels, freshDraft, clearSubmitError],
  );
  /** 让 effect 里的恢复逻辑总能调到最新的 `loadDraft`，不必把它的依赖全塞进 effect。 */
  const loadDraftRef = useRef(loadDraft);
  loadDraftRef.current = loadDraft;

  // 自动保存：停止输入 400ms 后落盘。切会话与提交走 `flushDraft` 立即补写，不等这个窗口。
  useEffect(() => {
    if (!meUserId || restoredForUser !== meUserId) return;
    const timer = setTimeout(() => {
      saveDraft(draftStorage, meUserId, activeThreadId, draftRecipe, draftScope);
      setDraftsVersion((version) => version + 1);
    }, 400);
    return () => clearTimeout(timer);
  }, [meUserId, restoredForUser, draftStorage, activeThreadId, draftRecipe, draftScope]);

  // 每次保存/删除都自增 `draftsVersion`，靠它重读 storage；`>= 0` 只是让这个 memo 依赖上该计数
  //（storage 变化本身不触发渲染）。
  const drafts = useMemo(
    () => (meUserId && draftsVersion >= 0 ? listDrafts(draftStorage, meUserId) : []),
    [meUserId, draftStorage, draftsVersion],
  );
  /** 有草稿的真实会话 id 集合：左栏据此标出草稿；未提交的新会话槽位不算。 */
  const draftThreadIds = useMemo(
    () => new Set(drafts.map((draft) => draft.slot).filter((slot) => slot !== NEW_SESSION_DRAFT)),
    [drafts],
  );

  /**
   * 2026-09-12 浏览器实测修复：这里是唯一的「切到某个会话」入口——左栏点击会话与首次提交都走
   * `openThread`，所以「打开已有会话」与「提交后落在时间线上」不会各自漂移（D-005）。打开会话也会
   * 收起历史抽屉（平板/手机档点选后要收）。
   *
   * 根因与接线链（2026-09-12）：
   * 1. `CreationSessionRail` 渲染出行，点击会话调用 `props.onSelectThread(item.id)`；
   * 2. 外壳把 `onSelectThread={openThread}` 传给左栏；
   * 3. `openThread(threadId)` 设置 `activeThreadId` 并收起已打开的抽屉；
   * 4. `CreationWorkspace` 经 props 拿到新的 `activeThreadId`，调用
   *    `resolveWorkspaceView("ready", activeThreadId)`，值为真时返回 `timeline`，
   *    于是渲染时间线视图而不是 hero 空态。
   *
   * `onThreadSelect` 回调让父级旁观选中事件而不拦截它；内部状态无论如何都会更新。
   */
  const openThread = useCallback(
    (threadId: string, options: { keepDraft?: boolean } = {}) => {
      if (!options.keepDraft && threadId !== liveDraftRef.current.threadId) {
        draftContextEpochRef.current += 1;
        flushDraft();
        loadDraft(threadId);
      }
      setActiveThreadId(threadId);
      setCenterView("workspace");
      onThreadSelect?.(threadId);
      setDrawers((current) =>
        current.historyOpen ? resolveExclusiveDrawer(current, "history", false) : current,
      );
    },
    [onThreadSelect, flushDraft, loadDraft],
  );

  /**
   * D-002/D-005：「新建会话」只起一个本地草稿。权威 thread 由第一次成功提交按当时选的作用域创建；
   * 在这里建会在每次放弃草稿时留下孤儿行，还会让上一个时间线一直显示成活动状态。
   */
  const startNewDraft = useCallback(() => {
    draftContextEpochRef.current += 1;
    if (meUserId) {
      const key = submissionIntentKey(meUserId, null);
      const previous =
        submissionIntentsRef.current.get(key) ?? readSubmissionIntent(draftStorage, key);
      submissionIntentsRef.current.delete(key);
      if (previous) clearSubmissionIntent(draftStorage, key, previous.requestId);
    }
    flushDraft();
    setActiveThreadId(null);
    setCenterView("workspace");
    // 没发出去的新会话草稿（如果有）会带回来；没有就摆一张全新的卡。
    loadDraft(null);
    setPendingDeleteId(null);
    setDrawers((current) =>
      current.historyOpen ? resolveExclusiveDrawer(current, "history", false) : current,
    );
    if (meUserId && typeof window !== "undefined") {
      writeLastOpenedThreadId(window.localStorage, meUserId, null);
    }
  }, [meUserId, draftStorage, flushDraft, loadDraft]);

  /** 会话改名（PATCH `/api/creation/threads/[id]`）；成功后失效会话列表，失败发反馈。 */
  const renameThread = useMutation({
    mutationFn: (input: { id: string; title: string }) =>
      api(`/api/creation/threads/${input.id}`, {
        method: "PATCH",
        json: { title: input.title },
      }),
    onSuccess: invalidateThreads,
    onError: (err) => notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-rename"),
  });

  /** 收藏/取消收藏，复用同一个 PATCH 端点；不做乐观更新，等列表重取。 */
  const favoriteThread = useMutation({
    mutationFn: (input: { id: string; favorite: boolean }) =>
      api(`/api/creation/threads/${input.id}`, {
        method: "PATCH",
        json: { favorite: input.favorite },
      }),
    onSuccess: invalidateThreads,
    onError: (err) =>
      notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-favorite"),
  });

  /** 软删会话（D-015）；成功后顺手清掉它的草稿与「上次打开」记录，删的是当前会话时退回新会话空态。 */
  const deleteThread = useMutation({
    mutationFn: (threadId: string) =>
      api(`/api/creation/threads/${threadId}`, { method: "DELETE" }),
    onSuccess: (_data, deletedThreadId) => {
      setPendingDeleteId(null);
      void invalidateThreads().catch(() => {});
      if (meUserId) {
        removeDraft(draftStorage, meUserId, deletedThreadId);
        setDraftsVersion((version) => version + 1);
      }
      if (activeThreadId === deletedThreadId) {
        setActiveThreadId(null);
        loadDraft(null);
      }
      // 刷新恢复的真相是服务端列表——被删除的会话不再可恢复。
      if (meUserId && typeof window !== "undefined") {
        const stored = readLastOpenedThreadId(window.localStorage, meUserId);
        if (stored === deletedThreadId) {
          writeLastOpenedThreadId(window.localStorage, meUserId, null);
        }
      }
    },
    onError: (err) => {
      setPendingDeleteId(null);
      notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "thread-delete");
    },
  });

  /**
   * composer 的远端校验通道（C-004）：防抖在 composer 侧（`VALIDATION_DEBOUNCE_MS`，300ms），它只发问，
   * 真正取数的是外壳。预检失败降级成「没有远端答案」——本地能力反馈加上下一次防抖重试足以恢复。
   */
  const handleValidateRequest = useCallback(
    async (recipe: GenerationRecipe) => {
      try {
        const result = await validateGenerationDraft({
          scope: draftScope,
          threadId: activeThreadId ?? undefined,
          recipe,
        });
        // 响应体畸形按「没有远端答案」处理，绝不让卡片崩。
        setValidateResult(
          result && typeof result.valid === "boolean" && Array.isArray(result.allCapabilities)
            ? result
            : null,
        );
      } catch {
        setValidateResult(null);
      }
    },
    [draftScope, activeThreadId],
  );

  // 2026-09-24：由目录决定 composer 渲染哪套能力——草稿路由对应的固定 family profile——这样第一轮校验
  // 往返之前选项就是对的。没有目录（取失败）时退回 D-017 的校验投影：第一个合法 profile；
  // 草稿本身非法时只渲染它自己模态的真实矩阵。
  const catalogCapability = useMemo(
    () =>
      catalogModels && catalogModels.length > 0
        ? capabilityForRecipe(catalogModels, draftRecipe)
        : null,
    [catalogModels, draftRecipe],
  );
  const validateCapability = useMemo(
    () =>
      validateResult
        ? validateResult.valid
          ? (validateResult.capabilities[0] ?? null)
          : // 非法草稿：只渲染它自己模态的真实矩阵。跨模态兜底（给图片草稿配视频 profile）会造出
            // 无意义的模态冲突，还会把提交按钮禁掉。
            (validateResult.allCapabilities.find(
              (entry) => entry.modality === validateResult.normalizedRecipe?.modality,
            ) ?? null)
        : null,
    [validateResult],
  );
  const composerCapability = catalogCapability ?? validateCapability;

  /**
   * 算下一轮发送的草稿：清掉 prompt 正文、引用与 seed，保留模型选择、输出规格和负向提示
   *（同一场景的多个镜头共用它们）。目录还没到手时退回该模态的内置默认；纯文本模式不经过目录，
   * 直接用清理后的草稿。
   */
  const nextTurnDraft = useCallback(
    (recipe: GenerationRecipe): GenerationRecipe => {
      const { seed: _seed, ...controls } = recipe.controls;
      const cleared = {
        ...recipe,
        prompt: { ...recipe.prompt, text: "" },
        inputs: [],
        controls,
      } as GenerationRecipe;
      if (!catalogModels || catalogModels.length === 0)
        return initialGenerationRecipe(recipe.modality);
      return recipe.mode === "text"
        ? cleared
        : recommendedRecipe(catalogModels, recipe.modality, cleared);
    },
    [catalogModels],
  );

  /**
   * D-002 第 6 条的首提交闭环：按草稿作用域创建会话（只限未提交会话），用 POST `/api/generations`
   * 冻结这次请求，然后原地切到时间线——不跳页。
   *
   * 失败只分类不抛：能力冲突进 `submitConflicts`（在字段旁显示），幂等冲突记 `idempotency`，
   * workflow 绑定丢失记 `workflow_missing`（专属文案），其余记 `failed`。
   */
  const submitDraft = useCallback(
    async (recipe: GenerationRecipe, requestId: string) => {
      if (submitInFlightRef.current || !meUserId) return;
      submitInFlightRef.current = true;
      const contextEpoch = draftContextEpochRef.current;
      const stillInContext = () =>
        liveDraftRef.current.userId === meUserId &&
        liveDraftRef.current.threadId === activeThreadId &&
        draftContextEpochRef.current === contextEpoch &&
        JSON.stringify(liveDraftRef.current.scope) === JSON.stringify(draftScope);
      const key = submissionIntentKey(meUserId, activeThreadId);
      const previous =
        submissionIntentsRef.current.get(key) ?? readSubmissionIntent(draftStorage, key);
      const fingerprint = JSON.stringify({ recipe, scope: draftScope });
      const intent: GenerationSubmissionIntent =
        previous &&
        previous.sourceThreadId === activeThreadId &&
        JSON.stringify({ recipe: previous.recipe, scope: previous.scope }) === fingerprint
          ? previous
          : {
              requestId,
              sourceThreadId: activeThreadId,
              threadId: activeThreadId,
              recipe: structuredClone(recipe),
              scope: structuredClone(draftScope),
            };
      submissionIntentsRef.current.set(key, intent);
      saveSubmissionIntent(draftStorage, key, intent);
      // 不依赖自动保存的延迟：刷新后同一配方才能与未确认的意图重新配对。
      saveDraft(draftStorage, meUserId, activeThreadId, recipe, draftScope);
      setSubmitPending(true);
      clearSubmitError();
      setSubmitConflicts([]);
      try {
        if (!intent.threadId) {
          intent.threadId = (await createCreationThread(intent.scope, intent.requestId)).id;
          // 显式新建会话会清除槽位；晚到的旧创建回执不能把它重新存回去。
          if (submissionIntentsRef.current.get(key)?.requestId === intent.requestId) {
            saveSubmissionIntent(draftStorage, key, intent);
          }
        }
        const threadId = intent.threadId;
        const outcome = await submitGeneration({
          threadId,
          recipe: intent.recipe,
          requestId: intent.requestId,
        });
        if (!outcome.ok) {
          if (!stillInContext()) return;
          if (outcome.failure.kind === "capability_conflict") {
            setSubmitConflicts(outcome.failure.conflicts);
          } else if (outcome.failure.kind === "idempotency_conflict") {
            reportSubmitError("idempotency");
          } else if (outcome.failure.kind === "workflow_missing") {
            reportSubmitError("workflow_missing");
          } else {
            reportSubmitError("failed");
          }
          return;
        }
        void invalidateThreads().catch(() => {});
        // 只有会话的第一次提交会改变 `activeThreadId`（因而触发时间线重取）；同一会话里后续每次发送
        // 都复用同一个 query key，不主动失效就会一直停在旧数据上，直到下一次轮询或刷新。
        void queryClient.invalidateQueries({ queryKey: ["creationTimeline", threadId] });
        if (submissionIntentsRef.current.get(key)?.requestId === intent.requestId) {
          submissionIntentsRef.current.delete(key);
          clearSubmissionIntent(draftStorage, key, intent.requestId);
        }
        // 发出去的草稿使命结束：先清掉它所在的槽位（首提交清的是新会话槽位），再落到会话上，
        // 带出下一轮的卡。
        const current = liveDraftRef.current;
        const sameContext = stillInContext();
        if (sameContext) {
          const nextRecipe =
            JSON.stringify(current.recipe) === JSON.stringify(intent.recipe)
              ? nextTurnDraft(intent.recipe)
              : current.recipe;
          removeDraft(draftStorage, meUserId, intent.sourceThreadId);
          saveDraft(draftStorage, meUserId, threadId, nextRecipe, current.scope);
          setDraftsVersion((version) => version + 1);
          openThread(threadId, { keepDraft: true });
          setDraftRecipe(nextRecipe);
        }
        // 已发送：像聊天输入框一样把 composer 清空——否则刚提交的 prompt 与引用还挂着，
        // 看起来像「点了发送但什么都没发生」。
        // 模型、与路由无关的规格和负向提示继续沿用（同一场景的多个镜头共用它们）；
        // prompt、引用与 seed 重置。
      } catch {
        if (stillInContext()) reportSubmitError("failed");
      } finally {
        submitInFlightRef.current = false;
        setSubmitPending(false);
      }
    },
    [
      activeThreadId,
      draftScope,
      draftStorage,
      invalidateThreads,
      meUserId,
      nextTurnDraft,
      openThread,
      queryClient,
      clearSubmitError,
      reportSubmitError,
    ],
  );

  /** 远端校验报出的冲突；校验通过或还没答时是空数组（空数组 = 没有冲突，不等于「没校验过」）。 */
  const validateConflicts = validateResult && !validateResult.valid ? validateResult.conflicts : [];

  // ── 选择器/时间线 → composer 的引用接线（T036/T037）────────────────────────
  // picker 模型负责去重（同版本 + 同角色）与序号重排；recipe 里的 frozenHash 只是客户端占位，
  // 提交 API 会用版本行的值覆盖（D-024 服务端裁决）。
  // 2026-09-24：引用统一走目录模型——由它按路由需要分配角色并推进路由（文本 → 首帧 → 多参考）。
  // 用户在选择器里点出的角色是显式选择，按槽位尊重，不被推断结果顶掉。
  /**
   * 把若干媒体版本加进草稿引用。有目录时交给目录模型按路由分配角色；目录缺失时退回 picker 模型的
   * 去重与序号规则。`role` 只在不是 `reference_*` 时当显式槽位；`reference_*` 与未传时都按媒体类型
   * 推断池角色，由模型决定挂到哪个参考位。
   */
  const addDraftReferences = useCallback(
    (items: { id: string; mediaType: string; label?: string }[], role?: GenerationInputRole) => {
      setDraftRecipe((current) => {
        if (!catalogModels || catalogModels.length === 0) {
          return withRecipeInputs(
            current,
            items.reduce(
              (inputs, item) =>
                appendPickerSelection(inputs, item, role ?? inferReferenceRole(item.mediaType)),
              current.inputs,
            ),
          );
        }
        const slot = role && !role.startsWith("reference_") ? role : undefined;
        return addReferences(catalogModels, current, items, slot);
      });
    },
    [catalogModels],
  );

  /**
   * 20260926 模型选择器重设计: the composer's model dropdown offers ONE row per
   * model family; applying one re-pins the profile that serves the draft's
   * current mode and conforms the output spec to it (D-009: the mode, prompt
   * and references are never touched).
   */
  const handleModelFamilySelect = useCallback(
    (familyId: string) => {
      if (!catalogModels || catalogModels.length === 0) return;
      setDraftRecipe((current) => applyFamily(catalogModels, current, familyId));
    },
    [catalogModels],
  );

  /** 视频模式策略仍写入受控 recipe；路由 owner 为目录模型。 */
  const handleVideoComposerRouteSelect = useCallback(
    (route: VideoComposerRoute) => {
      setDraftRecipe((current) => applyVideoComposerRoute(catalogModels ?? [], current, route));
    },
    [catalogModels],
  );

  /** 选择器里点「加入引用」：单条资产 + 用户选的角色。 */
  const handleAddToReferences = useCallback(
    (asset: AssetPickerItem, role: GenerationInputRole) => {
      addDraftReferences([{ id: asset.id, mediaType: asset.mediaType }], role);
    },
    [addDraftReferences],
  );

  /**
   * 20260926 fix: the composer's @ menu picks an asset and the shell owns the
   * role inference (D-012) — no explicit role means the picker's own
   * media-kind default. Same `addDraftReferences` path the drawer picker uses.
   */
  const handleAddReferenceFromComposer = useCallback(
    (asset: ComposerReferenceOption) => {
      addDraftReferences(
        [{ id: asset.id, mediaType: asset.mediaType }],
        inferReferenceRole(asset.mediaKind),
      );
    },
    [addDraftReferences],
  );

  /**
   * 把时间线里的一个输出当下一轮引用。还没落成媒体版本的输出（拿不到版本号）直接不动作；
   * 角色交给引用模型按媒体类型推断。
   */
  const handleUseOutputAsReference = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      const versionId = output.mediaVersionId;
      if (!versionId) return;
      addDraftReferences([{ id: versionId, mediaType: output.mediaKind ?? request.modality }]);
    },
    [addDraftReferences],
  );

  // T037：候选卡上的「归档到项目」把那个版本送进检查器（2026-09-25：本会话标签已去掉，
  // 抽屉保持当前选择器标签不变）。
  const handleArchiveCandidate = useCallback(
    (output: TimelineOutputView) => {
      const versionId = output.mediaVersionId;
      if (!versionId) return;
      setInspectorVersionId(versionId);
      // 换了检查目标就从零开始归档流程（清掉目标项目、预览与错误）。
      setArchiveProjectId(null);
      setArchivePreview(null);
      setArchiveError(false);
      // 2026-09-12：检查器各档都是覆盖式抽屉。
      openDrawer("assets", true);
    },
    [openDrawer],
  );

  // T-E04-F05-019：候选卡上的变体/延长/重制——每个都建一条新的生成请求，用 `parentRequestId` 与
  // `sourceCandidateId` 挂到来源上（D-011 血缘）。结果经 Feedback owner 上报（F-019），不用页面横幅。
  /** 三个派生动作共用的实现；`operation` 决定是变体、延长还是重制，失败不抛给卡片。 */
  const handleDeriveAction = useCallback(
    async (
      output: TimelineOutputView,
      _request: TimelineRequestView,
      operation: DeriveOperation,
    ) => {
      const candidateId = output.mediaVersionId ?? output.id;
      if (!candidateId) return;
      try {
        // 一次用户动作一个新幂等键：同键重放的 POST 只会重放原请求/任务，不会执行两次（D-002）。
        const clientRequestId = `derive-${operation}-${crypto.randomUUID()}`;
        const result = await createDerivation({
          sourceCandidateId: candidateId,
          operation,
          clientRequestId,
        });
        // 刷新时间线，让新的派生请求出现。
        void queryClient.invalidateQueries({
          queryKey: ["creationTimeline", result.threadId],
        });
        useFeedbackStore.getState().notify({
          tone: "success",
          message: t.creationTimelineDeriveCreated,
          mergeKey: "creation-derive",
        });
      } catch (err) {
        notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "creation-derive");
      }
    },
    [queryClient, t],
  );

  /** 三个派生动作只是 `operation` 不同，这里按卡片上的按钮分别暴露。 */
  const handleVariant = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "variant");
    },
    [handleDeriveAction],
  );

  const handleExtend = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "extend");
    },
    [handleDeriveAction],
  );

  const handleRegenerate = useCallback(
    (output: TimelineOutputView, request: TimelineRequestView) => {
      void handleDeriveAction(output, request, "regenerate");
    },
    [handleDeriveAction],
  );

  /**
   * AI 润色：一次文本模型调用，技能由服务端按所选模型族注入。失败经 Feedback owner 上报，
   * 草稿保持原样——返回 null，让调用方继续用原文。
   */
  const handlePolish = useCallback(
    async (recipe: GenerationRecipe, familyId: string): Promise<string | null> => {
      // 引用按角色折算成润色接口要的三个计数：`edit_target` 与参考视频算视频，参考音频算音频，其余算图片。
      const kinds = { image: 0, video: 0, audio: 0 };
      for (const input of recipe.inputs) {
        if (input.role === "reference_video" || input.role === "edit_target") kinds.video += 1;
        else if (input.role === "reference_audio") kinds.audio += 1;
        else kinds.image += 1;
      }
      // 视频草稿带上时长/画幅/原生音频；图片草稿只带画幅（其余参数对图片无意义）。
      const video = recipe.modality === "video" ? recipe.output.video : null;
      try {
        const result = await polishPromptText({
          text: recipe.prompt.text,
          familyId,
          modality: recipe.modality,
          mode: recipe.mode,
          references: kinds,
          ...(video
            ? {
                durationSec: video.durationSec,
                aspect: video.aspect,
                nativeAudio: video.audioIntent === "native",
              }
            : { aspect: recipe.modality === "image" ? recipe.output.image.aspect : undefined }),
        });
        if (result.ok) return result.text;
        notifyHomeOperationError(
          result.reason === "text_model_unavailable"
            ? t.generationComposerPolishNoModel
            : t.generationComposerPolishFailed,
          "creation-polish",
        );
      } catch {
        notifyHomeOperationError(t.generationComposerPolishFailed, "creation-polish");
      }
      return null;
    },
    [t],
  );

  // ── C-008 归档预览/提交（T-E06-F08-038）────────────────────────────────────
  /** 第一步：读一次「版本 → 项目」的归档计划，只读；失败置 `archiveError`，不抛给卡片。 */
  const handleArchivePreview = useCallback(async (versionId: string, projectId: string) => {
    setArchivePending(true);
    setArchiveError(false);
    setArchivePreview(null);
    try {
      setArchivePreview(await previewMediaArchive(versionId, projectId));
    } catch {
      setArchiveError(true);
    } finally {
      setArchivePending(false);
    }
  }, []);

  /** 第二步：幂等提交归档（重放由服务端识别）；成功后失效资产页，让 membership 变化可见。 */
  const handleArchiveConfirm = useCallback(
    async (versionId: string, projectId: string) => {
      setArchivePending(true);
      setArchiveError(false);
      try {
        await commitMediaArchive(versionId, projectId);
        setArchivePreview(null);
        // 版本的 membership 变了——刷新已加载的资产页。
        queryClient.invalidateQueries({ queryKey: ["creationAssets"] });
      } catch {
        setArchiveError(true);
      } finally {
        setArchivePending(false);
      }
    },
    [queryClient],
  );

  /**
   * F-015：作用域感知的上传入口。composer 报告选中的文件，这里按草稿的作用域 POST 到
   * `/api/creation/assets/upload`（服务端重新解析用户与作用域，外部项目会被拒），每个存下来的版本
   * 都经 picker 模型的去重/重编号规则追加成草稿引用。单文件被拒与整批失败都经 Feedback owner 上报
   *（D-009）——上传失败不会动草稿里已有的引用。
   */
  const handleUploadFiles = useCallback(
    async (files: FileList | null, slotRole?: GenerationInputRole) => {
      const selected = files ? Array.from(files) : [];
      if (selected.length === 0) return;
      setUploadPending(true);
      try {
        const versions = await uploadCreationAssets({ scope: draftScope, files: selected });
        const stored = versions.filter(isUploadedVersion);
        if (stored.length > 0) {
          addDraftReferences(
            stored.map((version) => ({
              id: version.id,
              mediaType: version.type,
              label: version.name,
            })),
            slotRole,
          );
        }
        // 被拒的文件逐个报一条；`result.error` 是服务端的稳定拒绝码，翻译成当前语言的名目。
        // 同一个 mergeKey 会把连续几条合成一个提示。
        for (const result of versions) {
          if (isUploadedVersion(result)) continue;
          useFeedbackStore.getState().notify({
            tone: "error",
            message: interpolateMessage(t.creationHomeUploadRejected, {
              name: result.name,
              reason: uploadRejectionReason(result.error, t),
            }),
            mergeKey: "creation-upload",
          });
        }
      } catch {
        notifyHomeOperationError(t.creationHomeUploadFailed, "creation-upload");
      } finally {
        setUploadPending(false);
      }
    },
    [addDraftReferences, draftScope, t],
  );

  /**
   * F-017：经预览用的同一个授权媒体入口下载候选——走共享的下载命令，绝不用裸存储路径。
   */
  const handleDownload = useCallback((output: TimelineOutputView) => {
    if (!output.mediaVersionId) return;
    triggerMediaVersionDownload(
      output.mediaVersionId,
      candidateDownloadFilename({
        mediaKind: output.mediaKind,
        ordinal: output.ordinal,
        mediaVersionId: output.mediaVersionId,
      }),
    );
  }, []);

  // D-012：中央槽继续接受 `children`（自定义内容优先于下面的默认工作区接线）。composer 现在自己持有
  // 引用槽位；「从资产库选」打开资产抽屉。
  /** 打开资产抽屉并切到指定标签；顺带清掉上一次的归档预览，免得串到新目标。 */
  const openAssetsDrawer = useCallback(
    (tab: AssetPickerTab) => {
      setPickerTab(tab);
      setArchivePreview(null);
      openDrawer("assets", true);
    },
    [openDrawer],
  );

  // ── 我的空间：记录 / 私人资产 / 草稿 ────────────────────────────────────────
  /** 我的空间只在中央区选中它、且调用方没塞 `children` 时可见（children 优先）。 */
  const spaceVisible = centerView === "space" && !children;
  // 记录列表：按状态过滤 + 关键词搜索分页；关键词进 query key，因此用延迟值，打字不打断渲染。
  const recordsQuery = useInfiniteQuery({
    queryKey: ["creationRecords", recordFilter, deferredRecordQuery],
    queryFn: ({ pageParam }) =>
      fetchCreationRecords({
        status: recordFilter,
        query: deferredRecordQuery,
        cursor: pageParam || null,
      }),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: !!me.data?.user && spaceVisible && spaceTab === "records",
  });
  /** 记录行；排序由服务端决定，这里只把分页拼起来。 */
  const records = useMemo(
    () => (recordsQuery.data?.pages ?? []).flatMap((page) => page.items),
    [recordsQuery.data],
  );
  // 我的空间的私人资产页：只取 `private` 标签，与选择器的私人标签同源但缓存分开。
  const spaceAssetsQuery = useInfiniteQuery({
    queryKey: ["creationSpaceAssets"],
    queryFn: ({ pageParam }) => listCreationAssets({ tab: "private", cursor: pageParam || null }),
    initialPageParam: "",
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: !!me.data?.user && spaceVisible && spaceTab === "assets",
  });
  /** 私人资产合并成选择器条目，可以直接复用为引用。 */
  const spaceAssets = useMemo<AssetPickerItem[]>(
    () =>
      (spaceAssetsQuery.data?.pages ?? []).reduce<AssetPickerItem[]>(
        (merged, page) => mergeAssetPage(merged, page.items ?? []),
        [],
      ),
    [spaceAssetsQuery.data],
  );
  /**
   * 把本地草稿映射成我的空间的列表行。标题优先取会话标题，取不到时给「未命名会话」；
   * 新会话草稿没有对应会话，标题固定为 null，由列表按「新会话」渲染。
   */
  const spaceDrafts = useMemo<CreationSpaceDraft[]>(
    () =>
      drafts.map((draft) => ({
        slot: draft.slot,
        prompt: draft.recipe.prompt.text,
        sessionTitle:
          draft.slot === NEW_SESSION_DRAFT
            ? null
            : threadItems.find((item) => item.id === draft.slot)?.title.trim() ||
              t.creationHomeUntitledSession,
        modality: draft.recipe.modality,
        referenceCount: draft.recipe.inputs.length,
        updatedAt: draft.updatedAt,
      })),
    [drafts, threadItems, t],
  );

  /**
   * 记录里的「重试」：拿该记录中第一个失败的输出做 `regenerate` 派生，建一条新请求。
   * 没有失败输出时不动作；结果经 Feedback owner 上报。
   */
  const retryRecord = useCallback(
    async (record: GenerationRecordRow) => {
      const failed = record.outputs.find((output) => output.state === "failed");
      if (!failed) return;
      try {
        const result = await createDerivation({
          sourceCandidateId: failed.id,
          operation: "regenerate",
          clientRequestId: `retry-${crypto.randomUUID()}`,
        });
        void queryClient.invalidateQueries({ queryKey: ["creationRecords"] });
        void queryClient.invalidateQueries({ queryKey: ["creationTimeline", result.threadId] });
        useFeedbackStore.getState().notify({
          tone: "success",
          message: t.creationSpaceRetried,
          mergeKey: "creation-retry",
        });
      } catch (err) {
        notifyHomeOperationError(taskSubmissionErrorMessage(err, t), "creation-retry");
      }
    },
    [queryClient, t],
  );

  /** 从我的空间复用版本：把版本加进草稿引用，再切回工作区。 */
  const reuseInWorkspace = useCallback(
    (items: { id: string; mediaType: string }[]) => {
      addDraftReferences(items);
      setCenterView("workspace");
    },
    [addDraftReferences],
  );

  /** 我的空间视图：分页、错误与重试状态原样交给 `CreationSpace` 显示。 */
  const spaceContent = (
    <CreationSpace
      tab={spaceTab}
      onTabChange={setSpaceTab}
      records={records}
      recordFilter={recordFilter}
      onRecordFilterChange={setRecordFilter}
      recordQuery={recordQuery}
      onRecordQueryChange={setRecordQuery}
      recordsLoading={recordsQuery.isPending}
      recordsError={recordsQuery.isError}
      onRecordsRetry={() => void recordsQuery.refetch()}
      recordsHasMore={recordsQuery.hasNextPage ?? false}
      onRecordsLoadMore={() => void recordsQuery.fetchNextPage().catch(() => {})}
      onOpenSession={(threadId) => openThread(threadId)}
      onRetryRecord={(record) => void retryRecord(record)}
      onUseRecordOutput={(versionId, mediaKind) =>
        reuseInWorkspace([{ id: versionId, mediaType: mediaKind }])
      }
      assets={spaceAssets}
      assetsLoading={spaceAssetsQuery.isPending}
      assetsError={spaceAssetsQuery.isError}
      onAssetsRetry={() => void spaceAssetsQuery.refetch()}
      assetsHasMore={spaceAssetsQuery.hasNextPage ?? false}
      onAssetsLoadMore={() => void spaceAssetsQuery.fetchNextPage().catch(() => {})}
      onUseAsset={(asset) => reuseInWorkspace([{ id: asset.id, mediaType: asset.mediaType }])}
      onDownloadAsset={(asset) =>
        triggerMediaVersionDownload(
          asset.id,
          candidateDownloadFilename({
            mediaKind: asset.mediaKind,
            ordinal: 0,
            mediaVersionId: asset.id,
          }),
        )
      }
      drafts={spaceDrafts}
      onContinueDraft={(slot) => (slot === NEW_SESSION_DRAFT ? startNewDraft() : openThread(slot))}
      onDeleteDraft={(slot) => {
        if (!meUserId) return;
        removeDraft(draftStorage, meUserId, slot === NEW_SESSION_DRAFT ? null : slot);
        setDraftsVersion((version) => version + 1);
      }}
    />
  );

  /** 中央区内容：`children` 优先；否则按 `centerView` 在我的空间与工作区之间切。 */
  const centralContent =
    children ??
    (spaceVisible ? (
      spaceContent
    ) : (
      <CreationWorkspace
        // 外壳没有渐进恢复流程（数据都在 react-query 里），固定传 ready；工作区的恢复中/恢复失败态
        // 在这里不会被触发。
        restorePhase="ready"
        activeThreadId={activeThreadId}
        composer={
          <GenerationComposer
            recipe={draftRecipe}
            onRecipeChange={setDraftRecipe}
            capability={composerCapability}
            remoteConflicts={[...validateConflicts, ...submitConflicts]}
            submitPending={submitPending}
            onValidateRequest={handleValidateRequest}
            onSubmit={submitDraft}
            onUpload={handleUploadFiles}
            uploadPending={uploadPending}
            catalogFamilies={catalogModels ?? []}
            onSelectModelFamily={handleModelFamilySelect}
            onSelectVideoRoute={handleVideoComposerRouteSelect}
            referenceOptions={referenceOptions}
            onAddReference={handleAddReferenceFromComposer}
          />
        }
        scopeShelf={
          // 草稿架只服务未提交会话，所以 committed 固定 false；已提交会话用下面的只读 chip 槽位。
          <CreationScopeShelf
            committed={false}
            selectedScope={draftScope}
            projects={scopeProjects}
            onScopeChange={setDraftScope}
          />
        }
        scopeChip={
          activeScope ? (
            <CreationScopeShelf committed selectedScope={activeScope} projects={scopeProjects} />
          ) : undefined
        }
        timeline={
          // T-E06-F07-037：真实请求摘要；每行自带 `outputs`（服务端 join），候选直接由行渲染。
          <CreationTimeline
            requests={timelineRequests}
            hasMore={timelineQuery.hasNextPage ?? false}
            loadMorePending={timelineQuery.isFetchingNextPage}
            onLoadMore={() => void timelineQuery.fetchNextPage().catch(() => {})}
            onDownload={handleDownload}
            onDelete={(output) => deleteOutput.mutate(output.id)}
            deletingOutputId={deleteOutput.isPending ? deleteOutput.variables : undefined}
            onUseAsReference={handleUseOutputAsReference}
            onArchive={handleArchiveCandidate}
            onVariant={handleVariant}
            // 只在该模型支持时才给「延长」（本地 H3 不支持）——否则卡片会直接说明动作不可用，
            // 而不是等提交后吃一个 422。
            onExtend={
              !catalogModels || modesForModality(catalogModels, "video").includes("extend")
                ? handleExtend
                : undefined
            }
            onRegenerate={handleRegenerate}
          />
        }
      />
    ));

  // T-E06-F08-038：页面没有注入检查器时，外壳按 D-012 的组件树把默认检查器与资产选择器组合起来。
  const inspectorContent = inspector ?? (
    <CreationAssetInspector
      version={inspectorVersion}
      availableProjects={pickerProjects}
      selectedProjectId={archiveProjectId}
      onProjectChange={setArchiveProjectId}
      preview={archivePreview}
      previewPending={archivePending}
      commitPending={archivePending}
      archiveError={archiveError}
      onArchivePreview={handleArchivePreview}
      onArchiveConfirm={handleArchiveConfirm}
      picker={
        <AssetPicker
          tab={pickerTab}
          onTabChange={(tab) => {
            setPickerTab(tab);
            setArchivePreview(null);
          }}
          items={pickerItems}
          loading={assetsQuery.isPending}
          hasMore={assetsQuery.hasNextPage ?? false}
          loadMorePending={assetsQuery.isFetchingNextPage}
          onLoadMore={() => void assetsQuery.fetchNextPage().catch(() => {})}
          onRemoveFromPrivate={(mediaVersionId) => removePrivateAsset.mutate(mediaVersionId)}
          removePendingId={
            removePrivateAsset.isPending ? (removePrivateAsset.variables ?? null) : null
          }
          availableProjects={pickerProjects}
          selectedProjectId={pickerProjectId}
          onProjectChange={(projectId) => {
            setPickerProjectId(projectId);
            setArchivePreview(null);
          }}
          selectedKeys={pickerSelectedKeys}
          onAddToReferences={handleAddToReferences}
        />
      }
    />
  );

  // 窄屏收起历史列表，给生成器留出完整宽度。
  const railMode = resolveRailMode(tier);
  const railVisible = railMode === "persistent" || drawers.historyOpen;
  const inspectorVisible = drawers.assetsOpen;
  const scrimVisible =
    (railMode === "drawer" && drawers.historyOpen) ||
    ((tier === "tablet" || tier === "mobile") && drawers.assetsOpen);
  useEffect(() => {
    if (railMode === "persistent") {
      setDrawers((current) => (current.historyOpen ? { ...current, historyOpen: false } : current));
    }
  }, [railMode]);

  // D-014（UI-06）：遮罩（抽屉）模式下打开的面板接收焦点、背景变 inert（Tab 因此被浏览器圈在面板里），
  // 关闭时把焦点还给触发元素。桌面常驻面板从不抢焦点，也不挡主区域。
  const railDrawerRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const prevScrimVisibleRef = useRef(false);
  useEffect(() => {
    if (scrimVisible && !prevScrimVisibleRef.current) {
      lastDrawerTriggerRef.current ??= document.activeElement as HTMLElement | null;
      // 打开的是历史抽屉、且左栏本身是抽屉形态时才聚焦左栏，否则聚焦检查器。
      const target =
        drawers.historyOpen && railMode === "drawer" ? railDrawerRef.current : inspectorRef.current;
      target?.focus();
    }
    if (!scrimVisible && prevScrimVisibleRef.current) {
      lastDrawerTriggerRef.current?.focus();
      lastDrawerTriggerRef.current = null;
    }
    prevScrimVisibleRef.current = scrimVisible;
  }, [scrimVisible, drawers.historyOpen, railMode]);

  function toggleInspector() {
    // 检查器现在只有覆盖式一种形态——顶栏这个按钮就是开/关滑出抽屉。
    openDrawer("assets", !drawers.assetsOpen);
  }

  /** 检查器开关键的无障碍标签：打开时显示「关闭资产」，关闭时显示「打开资产」。 */
  const inspectorToggleLabel = drawers.assetsOpen
    ? t.creationHomeCloseAssets
    : t.creationHomeOpenAssets;

  if (me.isError) {
    // F-019：身份失败是标准的整页状态，不是首页自带一套配色的局部横幅（D-014/D-010 走 token + 真重试）；
    // 而且到这里就返回，后面不会再有用户维度的请求继续跑。
    return (
      <ErrorPage
        title={t.error_title}
        message={t.errNetwork}
        onRetry={() => void me.refetch()}
        retryLabel={t.error_retry}
        goHomeLabel={t.error_go_home}
        refreshLabel={t.error_refresh}
        detailsLabel={t.error_details}
      />
    );
  }

  const restoringDraft = !children && (!meUserId || restoredForUser !== meUserId);
  return (
    <div
      className="creation-shell"
      data-tier={tier}
      data-rail-collapsed="false"
      data-rail-drawer={drawers.historyOpen ? "true" : "false"}
      data-inspector-open={drawers.assetsOpen ? "true" : "false"}
      onKeyDown={(event) => {
        // D-010：Escape 关掉当前打开的抽屉（键盘路径）。
        if (event.key === "Escape") setDrawers({ historyOpen: false, assetsOpen: false });
      }}
    >
      <header className="creation-topbar" inert={scrimVisible || undefined}>
        {hasRailToggle(tier) && (
          <button
            type="button"
            className="creation-icon-btn"
            aria-label={
              drawers.historyOpen ? t.creationHomeCloseHistory : t.creationHomeOpenHistory
            }
            aria-expanded={drawers.historyOpen}
            onClick={() => openDrawer("history", !drawers.historyOpen)}
          >
            <PanelLeft size={18} aria-hidden="true" />
          </button>
        )}
        <span className="creation-topbar-title">{t.appName}</span>
        {!children && (
          <div
            className="creation-view-switch"
            role="tablist"
            aria-label={t.creationViewSpace}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === "Home"
                  ? "workspace"
                  : event.key === "End"
                    ? "space"
                    : centerView === "workspace"
                      ? "space"
                      : "workspace";
              setCenterView(next);
              event.currentTarget
                .querySelector<HTMLButtonElement>(`[data-view-option="${next}"]`)
                ?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={centerView === "workspace"}
              tabIndex={centerView === "workspace" ? 0 : -1}
              className="creation-view-option"
              data-view-option="workspace"
              onClick={() => setCenterView("workspace")}
            >
              <Clapperboard size={15} aria-hidden="true" />
              {t.creationViewWorkspace}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={centerView === "space"}
              tabIndex={centerView === "space" ? 0 : -1}
              className="creation-view-option"
              data-view-option="space"
              onClick={() => setCenterView("space")}
            >
              <Layers3 size={15} aria-hidden="true" />
              {t.creationViewSpace}
              {drafts.length > 0 && <span className="creation-view-dot" aria-hidden="true" />}
            </button>
          </div>
        )}
        <div className="ml-auto flex items-center gap-1">
          <StudioBackdropControl />
          <button
            type="button"
            className="creation-icon-btn"
            aria-label={inspectorToggleLabel}
            aria-expanded={drawers.assetsOpen}
            onClick={toggleInspector}
          >
            <Images size={17} aria-hidden="true" />
            <span className="creation-assets-label">{t.assets}</span>
          </button>
        </div>
      </header>

      {/* 网格第 2 行第 1 列：常驻会话栏必须排在中央 main 之前——自动放置按 DOM 顺序填列（D-011）。 */}
      <AppSidebar
        layout="container"
        className="creation-rail"
        ariaLabel={t.creationHomeSessionRail}
        ariaHidden={!railVisible}
        inert={!railVisible || (scrimVisible && inspectorVisible)}
        panelRef={railDrawerRef}
        collapsible={false}
        brand={
          <div className="studio-rail-heading">
            <HomeRailBrand />
            {railMode === "drawer" && (
              <button
                type="button"
                className="creation-icon-btn"
                aria-label={t.creationHomeCloseHistory}
                onClick={() => openDrawer("history", false)}
              >
                <X size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        }
        primaryAction={<HomeRailActions onNewThread={startNewDraft} />}
        search={<CreationSessionSearch query={searchQuery} onQueryChange={setSearchQuery} />}
        navigation={
          <CreationSessionRail
            hideHeader
            items={railItems}
            query={searchQuery}
            onQueryChange={setSearchQuery}
            activeThreadId={activeThreadId}
            onSelectThread={openThread}
            onNewThread={startNewDraft}
            newThreadPending={false}
            onRenameThread={(threadId, title) => renameThread.mutate({ id: threadId, title })}
            onToggleFavorite={(threadId, favorite) =>
              favoriteThread.mutate({ id: threadId, favorite })
            }
            pendingDeleteId={pendingDeleteId}
            onDeleteRequest={setPendingDeleteId}
            onDeleteConfirm={(threadId) => deleteThread.mutate(threadId)}
            onDeleteCancel={() => setPendingDeleteId(null)}
            deletePending={deleteThread.isPending}
            hasMore={threadsQuery.hasNextPage ?? false}
            loadMorePending={threadsQuery.isFetchingNextPage}
            onLoadMore={() => void threadsQuery.fetchNextPage().catch(() => {})}
            loadError={threadsQuery.isError}
            onRetryLoad={() => void threadsQuery.refetch()}
            draftThreadIds={draftThreadIds}
          />
        }
        status={<ConnectionStatusLight />}
        account={<AccountDock />}
      />

      {/* 网格第 2 行第 2 列（≥768）：hero + composer / 时间线。 */}
      <AccountSettingsHost />
      <main className="creation-center" inert={scrimVisible || undefined}>
        <div
          className="creation-center-inner"
          aria-busy={restoringDraft}
          inert={restoringDraft || undefined}
        >
          {centralContent}
        </div>
      </main>

      <aside
        ref={inspectorRef}
        tabIndex={-1}
        className="creation-inspector"
        aria-label={t.creationHomeAssetInspector}
        aria-hidden={!inspectorVisible}
        inert={!inspectorVisible}
      >
        {inspectorVisible && (
          <div className="studio-inspector-head">
            <span>{t.assets}</span>
            <button
              type="button"
              className="creation-icon-btn"
              aria-label={t.creationHomeCloseAssets}
              onClick={() => openDrawer("assets", false)}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        )}
        {inspectorContent}
      </aside>

      {scrimVisible && (
        <>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: aria-hidden backdrop; keyboard users close drawers with Escape or the icon rail toggles */}
          <div
            className="creation-scrim"
            aria-hidden="true"
            onClick={() => setDrawers({ historyOpen: false, assetsOpen: false })}
          />
        </>
      )}
    </div>
  );
}
