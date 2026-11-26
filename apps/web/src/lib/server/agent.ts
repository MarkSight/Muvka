import { resolveProjectScenario } from "@/lib/server/scenarios";
import { skeletonProgress } from "@/lib/skeletonProgress";
import type { LlmStreamHandlers } from "@muvka/agent";
import {
  AgentSession,
  DEFAULT_BASE_PROMPT,
  DEFAULT_ROLE_PROMPT,
  FrozenPrompt,
  IdleManager,
  type ProjectStateAccess,
  ToolRegistry,
  buildAgentToolRegistry,
} from "@muvka/agent";
import {
  type DbTransaction,
  type MuvkaDb,
  agentSessions,
  assets,
  chapterEvents,
  chapters,
  characterBios,
  creativeMemory,
  derivedAssets,
  directorStyles,
  episodeOutlines,
  episodeProductionWorkspaces,
  genreStrategies,
  novelMemory,
  novels,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
  storyBible,
  storyboardAssets,
  storyboards,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
  worldbuilding,
} from "@muvka/db";
import {
  type AssetMentionCatalogItem,
  DecisionAnswerSchema,
  ProductionWorkspaceKind,
  ScriptWorkspaceKind,
  StoryboardRowInputSchema,
  type TaskType,
  UNTITLED_NOVEL,
  assertTaskCreatable,
  modelKindForTask,
  newId,
  nextAvailableEpisode,
  normalizeScriptEpisodeInput,
  now,
  parseEpisodeNumber,
  parseTaggedOutputs,
  projectChange,
  projectChangeResult,
  readAssetVisualSpec,
  resolveStoryboardAssetRefs,
  storyboardRowInputToWriteRow,
} from "@muvka/shared";
import { and, asc, desc, eq, inArray, like } from "drizzle-orm";
import { z } from "zod";
import { readAgentArchiveChunk, searchAgentArchive, writeAgentArchiveChunk } from "./agentArchive";
import { type EpisodeCaptureRef, inferEpisodeCaptureRef } from "./agentCapture";
import {
  getActiveAgentSessionId,
  persistAgentSession,
  saveAgentTranscriptRow,
} from "./agentConversations";
import { readAgentSettings } from "./agentSettings";
import {
  type AgentTranscriptMessage,
  type AgentTranscriptSnapshot,
  type AgentTranscriptTurnState,
  finishAgentTranscriptTurn,
  normalizeAgentTranscript,
  type persistedAgentTranscript,
  projectAgentTranscriptEvent,
} from "./agentTranscript";
import { createApprovalContext } from "./approvalHost";
import { assetMentionCatalog } from "./assetMentionCatalog";
import { auditOwner } from "./audit/auditOwner";
import { auditedStateAccess } from "./audit/auditTurn";
import { automationActive } from "./automationPolicy";
import { serverContext } from "./context";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";
import {
  createAsset,
  deleteAssets,
  deleteDerivedAssets,
  deriveAsset,
  linkEpisodeAsset,
  replaceEpisodeAssets,
  unlinkEpisodeAssets,
  updateAsset,
  updateDerivedAsset,
} from "./dataObjects/assetCommands";
import { resolveEffectiveCharacterBinding } from "./dataObjects/continuityCommands";
import {
  deleteEpisodeWorkspaces,
  deleteScriptWorkspaces,
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./dataObjects/documentCommands";
import {
  appendChapters,
  createCreativeMemory,
  createNovel,
  deleteChapterEvents,
  deleteChapters,
  deleteCharacterBios,
  deleteCreativeMemory,
  deleteEpisodeOutlines,
  deleteNovelMemory,
  deleteNovels,
  deleteStoryBible,
  deleteWorldbuilding,
  replaceChapterEvents,
  replaceChapters,
  replaceCharacterBios,
  replaceEpisodeOutlines,
  replaceWorldbuilding,
  updateChapter,
  updateNovel,
  upsertChapterEvents,
  upsertCharacterBio,
  upsertEpisodeOutline,
  upsertNovelMemory,
  upsertStoryBible,
  upsertWorldbuilding,
} from "./dataObjects/narrativeCommands";
import { controlRun, startProductionRun } from "./dataObjects/productionRunCommands";
import { applyProjectTextReplacement } from "./dataObjects/projectTextReplace";
import { deleteScriptEpisodes } from "./dataObjects/scriptEpisodeCommands";
import {
  deleteStoryboards,
  replaceStoryboardAssetRefs,
  unlinkStoryboardAsset,
  writeStoryboards,
} from "./dataObjects/storyboardCommands";
import {
  createTrack,
  deleteTracks,
  replaceTrackReferences,
  replaceTrackStoryboards,
  updateTrack,
} from "./dataObjects/trackCommands";
import { defaultModelRefForTaskType } from "./defaultModels";
import { serializeEpisodeRevision } from "./episodeRevisionSerializer";
import { createProjectFlowGuard } from "./flowGuardConfig";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { deleteAssetRows, deleteDerivedAssetRows, deleteStoryboardRows } from "./mediaMutations";
import {
  assertChapterWritingAllowed,
  countProjectChapterEvents,
  deleteChapterEventsAndResequence,
  replaceChapterEventsForChapter,
  replaceProjectChapterEvents,
  selectChapterEventsForAgent,
  selectProjectChaptersInStoryOrder,
  upsertChapterEventsInStoryOrder,
} from "./novelOrdering";
import { enqueueChapterWritingResult } from "./novelTasks";
import { requestProductionDecision, resolveProductionDecision } from "./productionDecisions";
import {
  DEFAULT_SKELETON_STEP_PAGE_CHARS,
  capTaskRowsForAgentContext,
  listPageView,
  offsetPageView,
  parseListPageRequest,
  skeletonStepPage,
  strategyFallback,
  summarizeEpisodeRows,
  summarizeSkeletonWorkspace,
} from "./projectStateContract";
import { REPLACEABLE_TEXT_FIELDS } from "./projectTextFields";
import { TextReplaceError, searchProjectText } from "./projectTextSearch";
import { appendClipPlanRows, parseClipPlanRows } from "./promoClipPlan";
import { autoEnqueueObjectPrompt, enqueueObjectPromptGeneration } from "./promptGeneration";
import { buildProjectAgentTurnContext } from "./promptInjectionPolicy";
import { skeletonSourceLockError } from "./skeletonSourceLock";
import { scopedSkillSource, skillSource } from "./skills";
/**
 * Agent 会话的宿主侧：把 `AgentSession`（provider 面向的消息历史）挂到项目上，
 * 并给 Agent 工具一个统一的项目状态读写网关 `stateAccess`。
 *
 * 数据通道：SSE 路由与后台任务 worker → `getAgentSession` / `runBackgroundAgentSkill`
 * → `AgentSession`（`@muvka/agent`）→ 事件经 `subscribe` 交给实时层。
 * 边界：系统提示词与工具循环在 `packages/agent`，模型与凭证解析在 `llm.ts`，
 * 事件编码在 agent 流式路由；本模块只做宿主绑定、状态网关和会话持久化适配。
 * 不变量：
 *   1. provider 面向的消息历史（`agentSessions.messages`）与用户可见 transcript
 *      （`agentSessions.transcript`，见 `saveAgentTranscript`）是两个独立持久域：
 *      transcript 绝不由 model-history 重建，也不回灌给 provider，两者的压缩与裁剪互不影响。
 *   2. 会话按 sessionId 缓存在 globalThis 上，只服务本进程；跨进程与重启后的恢复以数据库行为准。
 *   3. `stateAccess` 的读写默认按 projectId 过滤（并按剧集收窄）；少数按外键 id 直查的
 *      读（分镜资产、轨分镜、轨引用）依赖调用方传本项目内的 id。用别的项目的 sessionId
 *      取会话一律抛 `AgentSessionNotFoundError`。
 *   4. 会话事件（`turn_started` → 增量/工具步骤 → `assistant_text`）只是实时反馈；
 *      恢复与长期记录都不看事件流，以落库的消息历史与 transcript 为准。
 * 性能/时序：会话缓存挂在 globalThis 而不是模块作用域——生产构建给每个 route handler 单独打包，
 * 模块级 Map 会让 POST/GET/DELETE 各看到一份注册表；`agentSessionRegistryIdentity` 为此提供测试入口。
 * 被源码文本扫描（见 `_tripwire-map.md`）：`apps/web/src/lib/server/agentHistoryPersistence.test.ts`、
 * 同目录的 `mediaMutationArchitecture.test.ts`、`promptEntryPolicy.test.ts`、`taskCreationPolicy.test.ts`，
 * `scripts/security-policy.test.mjs`，以及目录扫描的 `dataObjects/ownershipPolicy.test.ts`。
 * 构成约束：注释里不得出现调用形态的表写入或退役的 task 类型名。
 */
import { createStoryboardRepairState } from "./storyboardRepairState";
import {
  replaceStoryboardAssets,
  shouldReplaceStoryboardSet,
  storyboardWriteApproval,
  validateAssetRefs,
  writeEpisodeStoryboardRows,
} from "./storyboardWrite";
import { resolveProjectTaskBinding } from "./taskCreationPolicy";

// ── 会话注册表与运行限制 ─────────────────────────────────────────────

/** 进程内的活会话：`AgentSession` 配一个空闲回收器，两者一起入缓存。 */
type LiveAgentSession = { session: AgentSession; idle: IdleManager };

/**
 * 每个对话一个活会话，全进程共用。生产构建把 route handler 分别打包，模块级 Map 会让
 * POST/GET/DELETE 各拿到一份注册表，所以缓存挂到 globalThis 上。
 * 缓存只服务本进程：跨进程与重启后的恢复以落库的消息历史为准。
 */
const agentSessionGlobal = globalThis as typeof globalThis & {
  __malAgentSessions?: Map<string, LiveAgentSession>;
};
if (!agentSessionGlobal.__malAgentSessions) {
  agentSessionGlobal.__malAgentSessions = new Map();
}
const sessions = agentSessionGlobal.__malAgentSessions;

/**
 * 后台分镜脚本（`promo-clip-plan`）技能的轮数下限。远端子 Agent 要多轮读项目状态才能提交
 * 一份结构化结果，而设置里 `maxToolRounds` 的默认值（24）往往不够，所以给这条后台路径设个
 * 下限，生效取值为 `max(全局设置, 48)`；其他会话仍用配置值。
 * 轮数到顶时：硬性完成契约（必须写库的工具）还没满足就抛 `incomplete`，保留草稿并标记未完成；
 * 否则补一次不带工具的收尾调用，保留已产出的内容（见 `packages/agent/src/session.ts`）。
 */
const BACKGROUND_PROMO_CLIP_MAX_TOOL_ROUNDS = 48;

/**
 * 暴露注册表实例本身，供测试证明分别求值的 route bundle 收敛到同一份缓存。
 * 返回值是内部 Map 的引用，只读判断用，不要写入。
 */
export function agentSessionRegistryIdentity(): object {
  return sessions;
}

// ── Agent 入参解析与写入委托 ─────────────────────────────────────────

type Db = MuvkaDb;
/** 事务内外通用的库句柄：同一段写入逻辑要在事务里复用同一批 helper 时才用。 */
type TransactionDb = MuvkaDb | DbTransaction;
type ScriptEpisodeRow = typeof scriptEpisodes.$inferSelect;
type AgentSessionRow = typeof agentSessions.$inferSelect;

/**
 * 按 `{ scriptEpisodeId | id | episode | name }` 这几种 Agent 传参形态解析一集剧本。
 * 依次尝试 id、集数（`episode`，或从 `name`/`content` 里解析出的集号）、精确 `name`；
 * 全落空返回 `undefined`，由调用方决定报 not_found 还是跳过，这里绝不新建行。
 */
function resolveEpisode(
  db: TransactionDb,
  projectId: string,
  ref: Record<string, unknown> | undefined,
): ScriptEpisodeRow | undefined {
  const id = ref?.scriptEpisodeId ?? ref?.id;
  if (typeof id === "string" && id) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, id)))
      .get();
  }
  const inferredEpisode =
    ref?.episode !== undefined
      ? Number(ref.episode)
      : typeof ref?.name === "string"
        ? parseEpisodeNumber(ref.name)
        : typeof ref?.content === "string"
          ? parseEpisodeNumber(ref.content)
          : null;
  if (inferredEpisode !== null && Number.isFinite(inferredEpisode)) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, inferredEpisode)),
      )
      .get();
  }
  if (typeof ref?.name === "string" && ref.name) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.name, ref.name)))
      .get();
  }
  return undefined;
}

/** 分镜行校验失败的定位信息，作为工具结果回给模型让它按行修正。 */
export interface StoryboardRowRepairHint {
  /** 出错行在本次写入数组里的下标，从 0 起。 */
  row: number;
  /** 出错字段路径，形如 `rows.3.characterBindings`。 */
  path: string;
  /** schema 校验的原始报错文本。 */
  message: string;
}

/**
 * 在宿主边界重新校验技能声明的分镜契约（`storyboardSchemaVersion === 1`），
 * 并一次性投影成可落库的宽松形状，避免同一批行被转换两次。
 * 版本不是 1 时原样放行：老的 `write_project_state` 调用方走的就是这条旁路。
 * 校验失败不抛错，逐行收集 `repairHints` 返回，好让模型自己改。
 */
export function normalizeAgentStoryboardRows(
  rows: unknown[],
  storyboardSchemaVersion: unknown,
):
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; repairHints: StoryboardRowRepairHint[] } {
  if (storyboardSchemaVersion !== 1) {
    return { ok: true, rows: rows as Record<string, unknown>[] };
  }

  const normalized: Record<string, unknown>[] = [];
  const repairHints: StoryboardRowRepairHint[] = [];
  rows.forEach((row, rowIndex) => {
    const parsed = StoryboardRowInputSchema.safeParse(row);
    if (parsed.success) {
      normalized.push(storyboardRowInputToWriteRow(parsed.data));
      return;
    }
    for (const issue of parsed.error.issues) {
      const suffix = issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
      repairHints.push({
        row: rowIndex,
        path: `rows.${rowIndex}${suffix}`,
        message: issue.message,
      });
    }
  });
  return repairHints.length > 0 ? { ok: false, repairHints } : { ok: true, rows: normalized };
}

/**
 * 把关系校验的报错文本反解成一条 `repairHints`：从「Storyboard row N」里取行号（取不到按 0），
 * 再按报错里的关键词匹配出错字段名；关键词都没命中时 path 只给到行。
 */
function storyboardRelationRepairHints(message: string): StoryboardRowRepairHint[] {
  const match = /Storyboard row (\d+)/.exec(message);
  const row = match ? Number(match[1]) : 0;
  const field = message.includes("sceneAssetId")
    ? "sceneAssetId"
    : message.includes("character") || message.includes("binding")
      ? "characterBindings"
      : message.includes("propAssetIds")
        ? "propAssetIds"
        : message.includes("blocking")
          ? "blocking"
          : message.includes("associatedAssetsIds")
            ? "associatedAssetsIds"
            : "";
  return [
    {
      row,
      path: field ? `rows.${row}.${field}` : `rows.${row}`,
      message,
    },
  ];
}

/**
 * 为自动捕获的集级块（如 `<scriptPlan>`）选定归属剧集；目标不明确时宁可不写。
 *
 * `ref` 是 `inferEpisodeCaptureRef` 的产物：tag／用户文本／界面信号，都没有时是 `{}`。规则：
 *   - 信号能解析出来 → 用它；
 *   - 信号解析不出来（过期的 id、不存在的集号）→ 返回 `undefined`，
 *     绝不把写错地址的规划静默改投到另一集；
 *   - 完全没有信号 → 全项目只有一集时才归给它，否则 `undefined`。
 *
 * 返回 `undefined` 会让调用方跳过这次捕获。跳过是安全的：执行类技能同时还会带显式
 * `scriptEpisodeId` 调 `write_project_state`，权威写入照样落地；丢的只是尽力而为的聊天
 * 镜像，比写错剧集强。
 */
function resolveCaptureEpisode(
  db: Db,
  projectId: string,
  ref: EpisodeCaptureRef,
): ScriptEpisodeRow | undefined {
  const resolved = resolveEpisode(db, projectId, ref);
  if (resolved) return resolved;
  const hasSignal = ref.scriptEpisodeId !== undefined || ref.episode !== undefined;
  if (hasSignal) return undefined;
  const all = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.projectId, projectId)).all();
  return all.length === 1 ? all[0] : undefined;
}

/** 先解析 Agent 的剧集寻址，再把这一集的写入委托给 owner（`saveScriptEpisode`）。 */
function saveAgentScriptEpisode(
  db: TransactionDb,
  projectId: string,
  data: Record<string, unknown>,
): ScriptEpisodeRow {
  const normalized = normalizeScriptEpisodeInput(data);
  const existing = resolveEpisode(db, projectId, { ...data, ...normalized });
  const siblings = existing
    ? []
    : db
        .select({ episode: scriptEpisodes.episode })
        .from(scriptEpisodes)
        .where(eq(scriptEpisodes.projectId, projectId))
        .all();
  const result = saveScriptEpisode(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: existing?.version,
    },
    {
      id: existing?.id ?? newId("sep"),
      episode:
        normalized.episode ??
        existing?.episode ??
        nextAvailableEpisode(siblings.map((row) => row.episode)),
      name: normalized.name || existing?.name || "",
      content: data.content !== undefined ? normalized.content : (existing?.content ?? ""),
      structured: normalized.structured ?? existing?.structured,
    },
  );
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

/**
 * 按集数解析既有剧集并返回数据库 id；没有匹配行返回 `null`。
 * 用作 Agent 文档流桥的 `onResolveEpisode`：桥要能把 `ep#N` 键换成真实 id，且不得新建行。
 */
export function resolveEpisodeId(projectId: string, episode: number): string | null {
  const { db } = serverContext();
  const row = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episode)))
    .get();
  return row?.id ?? null;
}

/**
 * 给指定集数补一行最小的「骨架」剧集并返回其 id；已存在则直接复用。
 * 用作 Agent 文档流桥的 `onEpisodeNeeded`：`<scriptItem>` 开标签一出现，桥就要用真实 id
 * 发文档流键，而不是先发 `ep#N` 占位。
 *
 * 骨架行的正文由同一回合稍后的 `captureStructured` / `write_project_state` 补全。
 */
export function ensureEpisodeSkeleton(projectId: string, episode: number): string {
  const { db } = serverContext();
  const existing = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episode)))
    .get();
  if (existing) return existing.id;
  const row = saveAgentScriptEpisode(db, projectId, { episode, name: `EP${episode}` });
  return row.id;
}

/**
 * 把项目级规划文档的写入委托给 owner（`saveScriptWorkspace`），失败抛 `Error(code)`。
 * `kind === "clip_plan"` 走追加语义：正文换行拼接，`structured.rows` 累加；其他 kind 直接覆盖。
 */
function saveAgentScriptWorkspace(
  db: Db,
  projectId: string,
  kind: string,
  content: string,
  structured?: Record<string, unknown>,
) {
  const current = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind)))
    .get();
  const nextStructured =
    kind === "clip_plan"
      ? {
          ...(current?.structured ?? {}),
          rows: appendClipPlanRows(
            parseClipPlanRows(current?.structured),
            parseClipPlanRows(structured),
          ),
        }
      : structured;
  const nextContent =
    kind === "clip_plan" && current?.content ? `${current.content}\n${content}` : content;
  const result = saveScriptWorkspace(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    { kind, content: nextContent, ...(nextStructured ? { structured: nextStructured } : {}) },
  );
  if (!result.ok) throw new Error(result.code);
  return projectChangeResult(result.changes, { ok: true, kind, version: result.value.version });
}

/** 把一集制作文档的写入委托给 owner（`saveEpisodeWorkspace`），失败抛 `Error(code)`。 */
function saveAgentEpisodeWorkspace(
  db: Db,
  projectId: string,
  scriptEpisodeId: string,
  kind: string,
  content: string,
  structured?: Record<string, unknown>,
) {
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      ),
    )
    .get();
  const result = saveEpisodeWorkspace(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    { scriptEpisodeId, kind, content, structured },
  );
  if (!result.ok) throw new Error(result.code);
  return projectChangeResult(result.changes, {
    ok: true,
    kind,
    scriptEpisodeId,
    version: result.value.version,
  });
}

/** 资源引用：`assetKind` 区分资产表与衍生资产表，Agent 侧统一用这一种形状传参。 */
interface AssetRef {
  assetId: string;
  assetKind: "asset" | "derived_asset";
}

/**
 * 把 Agent 传来的引用列表归一成 `AssetRef`：字符串按 `defaultKind` 处理，
 * 对象只在 `assetKind === "derived_asset"` 时归为衍生资产，其余都当普通资产；
 * 既不是字符串也不是带 `assetId` 的对象直接丢弃。不是数组时返回空列表。
 */
function toAssetRefs(value: unknown, defaultKind = "asset"): AssetRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry): AssetRef | null => {
      if (typeof entry === "string") {
        return { assetId: entry, assetKind: defaultKind as AssetRef["assetKind"] };
      }
      if (entry && typeof entry === "object" && typeof (entry as AssetRef).assetId === "string") {
        const kind = (entry as { assetKind?: string }).assetKind === "derived_asset";
        return {
          assetId: (entry as AssetRef).assetId,
          assetKind: kind ? "derived_asset" : "asset",
        };
      }
      return null;
    })
    .filter((ref): ref is AssetRef => ref !== null);
}

/**
 * 把模型给的动作词收敛到写入网关认识的集合；认不出的词一律当 `upsert`（模型自造词
 * 不该变成「不支持的操作」）。
 * 返回的 action 决定 `write()` 走删除、整体替换还是逐行 upsert 分支。
 */
function stateAction(action?: string): string {
  return action === "create" ||
    action === "update" ||
    action === "replace" ||
    action === "delete" ||
    action === "link" ||
    action === "unlink" ||
    action === "reorder"
    ? action
    : "upsert";
}

/**
 * 从 data 里按 `keys` 收集去重后的 id：值可以是字符串，也可以是字符串数组。
 * 删除类分支各自传别名（如 `assetIds`、`derivedAssetIds`），所以 `keys` 可换。
 */
function idsFromData(data: Record<string, unknown>, keys = ["ids", "id"]): string[] {
  const ids = new Set<string>();
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value) ids.add(value);
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string" && item) ids.add(item);
    }
  }
  return [...ids];
}

/**
 * 取 `data[key]` 当行数组；不是数组时把整个 `data` 当单行。
 * 于是模型既可以传 `{ rows: [...] }`，也可以把单行直接放在顶层。
 */
function rowsFromData(data: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = data[key];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [data];
}

/**
 * 章节字数的回退值，只在模型没给 `wordCount` 时用。
 * 按 `[\p{L}\p{N}]+` 的连续段当词计数；中文正文没有词间空格，长段落会被算成一个词，
 * 所以中文结果明显偏小（480 字实测报 80），仅作粗略估计。
 */
function wordCount(content: string): number {
  const compact = content.trim();
  if (!compact) return 0;
  const words = compact.match(/[\p{L}\p{N}]+/gu);
  return words?.length ?? compact.length;
}

/** 构造一条项目变更事件；`extra` 用来带 `scriptEpisodeId` 等定位字段。 */
function change(domain: Parameters<typeof projectChange>[0], projectId: string, extra = {}) {
  return projectChange(domain, { projectId, ...extra });
}

/** 删除若干集剧本，返回删除条数；失败抛 `Error(code)`，由工具层转成工具错误。 */
function deleteAgentScriptEpisodes(db: Db, projectId: string, ids: string[]): number {
  const result = deleteScriptEpisodes(
    db,
    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
    ids,
  );
  if (!result.ok) throw new Error(result.code);
  return result.value.count;
}

/** 删除若干章节行（owner 在同事务里级联删事件行），返回删除条数；失败抛 `Error(code)`。 */
function deleteChapterRows(db: Db, projectId: string, ids: string[]): number {
  const result = deleteChapters(
    db,
    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
    ids,
  );
  if (!result.ok) throw new Error(result.code);
  return result.value.count;
}

/** 术语匹配给 Agent 的上下文长度：比界面短，避免把大段正文带进上下文。 */
const AGENT_TEXT_MATCH_CONTEXT = 20;

const AgentTextReplaceData = z
  .object({
    find: z.string().min(1).max(200),
    replace: z.string().max(200),
    options: z
      .object({ caseSensitive: z.boolean().default(true), wholeWord: z.boolean().default(false) })
      .strict()
      .prefault({}),
    selections: z
      .array(
        z
          .object({
            objectKind: z.string().min(1),
            objectId: z.string().min(1),
            sourceHash: z.string().min(1),
            fields: z
              .array(
                z
                  .object({
                    ref: z
                      .object({
                        objectKind: z.string().min(1),
                        objectId: z.string().min(1),
                        fieldId: z.string().min(1),
                        path: z.array(z.union([z.string(), z.number().int()])).optional(),
                      })
                      .strict(),
                    matchIndexes: z.union([z.literal("all"), z.array(z.number().int())]),
                  })
                  .strict(),
              )
              .min(1),
          })
          .strict(),
      )
      .max(2000),
  })
  .strict();

/** `read_project_state` 的 `text_matches`：只读搜索，上下文截短，带 `sourceHash` 供后续选择。 */
function readTextMatches(db: Db, projectId: string, query: Record<string, unknown> | undefined) {
  const find = typeof query?.find === "string" ? query.find : "";
  if (find.length < 1 || find.length > 200) return { error: "invalid_input" };
  const groups = Array.isArray(query?.groups) ? query.groups.map(String) : undefined;
  const known = new Set<string>(REPLACEABLE_TEXT_FIELDS.map((spec) => spec.group));
  if (groups?.some((group) => !known.has(group))) return { error: "invalid_input" };
  try {
    const result = searchProjectText(db, projectId, {
      find,
      options: {
        caseSensitive: query?.caseSensitive !== false,
        wholeWord: query?.wholeWord === true,
      },
      groups: groups as never,
    });
    return {
      items: result.items.map((item) => ({
        ...item,
        fields: item.fields.map((field) => ({
          ...field,
          matches: field.matches.map((match) => ({
            ...match,
            before: match.before.slice(-AGENT_TEXT_MATCH_CONTEXT),
            after: match.after.slice(0, AGENT_TEXT_MATCH_CONTEXT),
          })),
        })),
      })),
      totals: result.totals,
    };
  } catch (error) {
    if (error instanceof TextReplaceError) return { error: error.code };
    throw error;
  }
}

/** `write_project_state` 的 `text_replacement` + `replace`：审批通过后才会走到这里，与 API 产出同一批次。 */
function writeTextReplacement(db: Db, projectId: string, data: Record<string, unknown>) {
  const parsed = AgentTextReplaceData.safeParse(data);
  if (!parsed.success) return { error: "invalid_input" };
  try {
    const result = applyProjectTextReplacement(
      db,
      { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
      parsed.data,
    );
    if (!result.ok) return { error: result.code };
    return projectChangeResult(result.changes, { ok: true, ...result.value });
  } catch (error) {
    if (error instanceof TextReplaceError) {
      return { error: error.code, details: error.details };
    }
    throw error;
  }
}

/**
 * 给 Agent 工具用的项目状态网关——模型读写结构化项目数据的唯一入口。
 *
 * 隔离：每个查询都带 projectId；`assets`、`storyboards`、`video_tracks` 等会先按
 * `{ scriptEpisodeId | episode | name }` 解析剧集来收窄范围。
 * 例外：`storyboard_assets`、`video_track_storyboards`、`video_track_references` 只按外键
 * id 查，不再回查项目归属——调用方必须传本项目内的 id。
 * 失败语义：读出问题返回 `{ error }` 而不抛，写失败返回 `{ error: code }`，让模型把错误
 * 当工具结果继续；只有少数文档写入的委托函数在 owner 失败时抛 `Error(code)`。
 * 边界：这里不直接写表，写入全部委托 `dataObjects/*.ts` 的 owner 命令。
 */
export function stateAccess(projectId: string): ProjectStateAccess {
  const { db, taskCenter } = serverContext();
  const describeWriteApproval: NonNullable<ProjectStateAccess["describeWriteApproval"]> = (
    kind,
    data,
    action = "upsert",
  ) => {
    if (kind === "storyboards") {
      const episode = resolveEpisode(db, projectId, data);
      if (!episode) return undefined;
      const normalized = normalizeAgentStoryboardRows(
        Array.isArray(data.rows) ? data.rows : [],
        data.storyboardSchemaVersion,
      );
      const snapshot = serializeEpisodeRevision(db, projectId, episode.id);
      const replacing = normalized.ok && shouldReplaceStoryboardSet(action, normalized.rows);
      return storyboardWriteApproval(
        projectId,
        episode.id,
        snapshot,
        Boolean(replacing && snapshot?.storyboards.length),
      );
    }
    if (kind === "storyboard_assets") {
      const storyboardId = String(data.storyboardId ?? data.id ?? "");
      const row = db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
        .get();
      if (!row) return undefined;
      const refs = db
        .select()
        .from(storyboardAssets)
        .where(
          and(eq(storyboardAssets.projectId, projectId), eq(storyboardAssets.storyboardId, row.id)),
        )
        .orderBy(asc(storyboardAssets.order), asc(storyboardAssets.id))
        .all();
      const next = resolveStoryboardAssetRefs(data, assetMentionCatalog(db, projectId)).refs;
      const removing = refs.some(
        (ref) =>
          !next.some((item) => item.assetId === ref.assetId && item.assetKind === ref.assetKind),
      );
      const snapshot = row.scriptEpisodeId
        ? serializeEpisodeRevision(db, projectId, row.scriptEpisodeId)
        : { row, refs };
      return storyboardWriteApproval(projectId, row.scriptEpisodeId, snapshot, removing);
    }
    // 术语替换改动面广，只要是 replace 动作就必须审批；撤销不对 Agent 开放。
    if (kind === "text_replacement" && action === "replace") {
      return { required: true, policyVersion: "security-dangerous-v1" };
    }
    return undefined;
  };
  return {
    describeWriteApproval,
    /**
     * 按 kind 读一段项目状态。返回行、概要或 `{ error }`；读失败不抛错。
     * `query` 的含义随 kind 变化，剧集相关的 kind 统一接受 `{ scriptEpisodeId | episode | name }`。
     */
    async read(kind, query) {
      switch (kind) {
        // 压缩掉的原文分块归档在 agentArchive，检索与分块读取都只做转发。
        case "agent_archive_search":
          return searchAgentArchive(db, {
            projectId,
            query: typeof query?.query === "string" ? query.query : "",
            offset: typeof query?.offset === "number" ? query.offset : undefined,
            limit: typeof query?.limit === "number" ? query.limit : undefined,
          });
        case "agent_archive_read":
          return readAgentArchiveChunk(db, {
            projectId,
            sessionId: typeof query?.sessionId === "string" ? query.sessionId : "",
            chunkIndex: typeof query?.chunkIndex === "number" ? query.chunkIndex : -1,
            maxChars: typeof query?.maxChars === "number" ? query.maxChars : undefined,
            offsetChars: typeof query?.offsetChars === "number" ? query.offsetChars : undefined,
          });
        case "novels":
          return db.select().from(novels).where(eq(novels.projectId, projectId)).all();
        case "story_bible":
          return db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
        case "novel_memory":
          return db.select().from(novelMemory).where(eq(novelMemory.projectId, projectId)).get();
        case "script_workspace": {
          const k = String(query?.kind ?? "skeleton");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy|clip_plan. Episode scripts are read via kind=script_episodes / script_episode.",
            };
          }
          const row = db
            .select()
            .from(scriptWorkspaces)
            .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, k)))
            .get();
          // 空的 kind=strategy 读是有歧义的：改编策略内嵌在骨架工作区里，不是独立工作区。
          // 这里显式兜一下，模型就不会在骨架已存在时报告「改编策略缺失」。
          if (!row && k === "strategy") {
            const skeleton = db
              .select({ id: scriptWorkspaces.id, structured: scriptWorkspaces.structured })
              .from(scriptWorkspaces)
              .where(
                and(
                  eq(scriptWorkspaces.projectId, projectId),
                  eq(scriptWorkspaces.kind, "skeleton"),
                ),
              )
              .get();
            const fallback = strategyFallback(
              !!skeleton && skeletonProgress(skeleton.structured)?.completed !== false,
            );
            if (fallback) return fallback;
          }
          // 骨架的 `structured` 是分段检查点（含全部逐集正文），实测比正文大一个数量级：
          // 整份回给模型会直接撑爆上下文窗口，所以只回目录，正文按 `stepKey/offset/limit` 分页取。
          if (!row || k !== "skeleton") return row;
          const stepKey = typeof query?.stepKey === "string" ? query.stepKey.trim() : "";
          if (!stepKey) return summarizeSkeletonWorkspace(row);
          const page = skeletonStepPage(row.structured, stepKey, {
            offset: typeof query?.offset === "number" ? query.offset : 0,
            limit:
              typeof query?.limit === "number" ? query.limit : DEFAULT_SKELETON_STEP_PAGE_CHARS,
          });
          if (!page) {
            return {
              error: `Unknown skeleton stepKey: ${stepKey}. Read without stepKey first to get the step catalog.`,
            };
          }
          return {
            kind: "skeleton",
            stepKey: page.stepKey,
            content: page.chars.join(""),
            total: page.total,
            nextOffset: page.nextOffset,
          };
        }
        case "script_episodes": {
          const ids = Array.isArray(query?.ids)
            ? (query?.ids as unknown[]).filter((v): v is string => typeof v === "string")
            : null;
          if (ids && ids.length > 0) {
            return db
              .select()
              .from(scriptEpisodes)
              .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, ids)))
              .orderBy(asc(scriptEpisodes.episode))
              .all();
          }
          // 概要列表：正文大字段按集单独取，避免撑大上下文；但要算出显式的
          // hasContent/contentChars，否则「有剧集记录」会被当成「剧本已写」——
          // `extractState` 说的是素材抽取进度，与剧本正文无关。
          const rows = db
            .select({
              id: scriptEpisodes.id,
              episode: scriptEpisodes.episode,
              name: scriptEpisodes.name,
              extractState: scriptEpisodes.extractState,
              version: scriptEpisodes.version,
              updatedAt: scriptEpisodes.updatedAt,
              content: scriptEpisodes.content,
            })
            .from(scriptEpisodes)
            .where(eq(scriptEpisodes.projectId, projectId))
            .orderBy(asc(scriptEpisodes.episode))
            .all();
          return summarizeEpisodeRows(rows);
        }
        case "script_episode": {
          const row = resolveEpisode(db, projectId, query);
          return (
            row ?? { error: "Script episode not found — pass { scriptEpisodeId | episode | name }" }
          );
        }
        case "production_workspace":
        case "episode_production_workspace": {
          const episode = resolveEpisode(db, projectId, query);
          if (!episode) {
            return {
              error:
                "Production workspaces are scoped to a script episode — pass { scriptEpisodeId } (or { episode }) in query.",
            };
          }
          const k = String(query?.kind ?? "shooting_plan");
          return db
            .select()
            .from(episodeProductionWorkspaces)
            .where(
              and(
                eq(episodeProductionWorkspaces.projectId, projectId),
                eq(episodeProductionWorkspaces.scriptEpisodeId, episode.id),
                eq(episodeProductionWorkspaces.kind, k),
              ),
            )
            .get();
        }
        case "script_episode_assets": {
          const episode = resolveEpisode(db, projectId, query);
          if (!episode) return { error: "Pass { scriptEpisodeId } to read episode assets" };
          return db
            .select()
            .from(scriptEpisodeAssets)
            .where(eq(scriptEpisodeAssets.scriptEpisodeId, episode.id))
            .all();
        }
        case "storyboard_assets": {
          const storyboardId = String(query?.storyboardId ?? "");
          if (!storyboardId) return { error: "Pass { storyboardId } to read storyboard assets" };
          return db
            .select()
            .from(storyboardAssets)
            .where(eq(storyboardAssets.storyboardId, storyboardId))
            .orderBy(asc(storyboardAssets.order))
            .all();
        }
        case "video_track_storyboards": {
          const videoTrackId = String(query?.videoTrackId ?? "");
          if (!videoTrackId) return { error: "Pass { videoTrackId } to read track storyboards" };
          return db
            .select()
            .from(videoTrackStoryboards)
            .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
            .orderBy(asc(videoTrackStoryboards.order))
            .all();
        }
        case "video_track_references": {
          const videoTrackId = String(query?.videoTrackId ?? "");
          if (!videoTrackId) return { error: "Pass { videoTrackId } to read track references" };
          return db
            .select()
            .from(videoTrackReferences)
            .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
            .orderBy(asc(videoTrackReferences.order))
            .all();
        }
        case "chapters":
          return listPageView(
            selectProjectChaptersInStoryOrder(db, projectId),
            parseListPageRequest(query),
          );
        case "chapter_events": {
          // 事件表随写作无界增长，且整章正文会按事件重复：只回窄投影的一页，正文按 `chapters` 分页取。
          const page = parseListPageRequest(query);
          return offsetPageView(
            selectChapterEventsForAgent(db, projectId, { limit: page.limit, offset: page.offset }),
            { ...page, total: countProjectChapterEvents(db, projectId) },
          );
        }
        case "character_bios":
          return db
            .select()
            .from(characterBios)
            .where(eq(characterBios.projectId, projectId))
            .all();
        case "worldbuilding":
          return db
            .select()
            .from(worldbuilding)
            .where(eq(worldbuilding.projectId, projectId))
            .all();
        case "episode_outlines":
          return db
            .select()
            .from(episodeOutlines)
            .where(eq(episodeOutlines.projectId, projectId))
            .all();
        case "assets": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(assets)
            .where(eq(assets.projectId, projectId))
            .all()
            .map((asset) => {
              // 视觉规格读不出来时别名给空数组，不让整条读失败。
              const visualSpec = readAssetVisualSpec(asset.structured);
              const aliases = visualSpec.status === "available" ? visualSpec.value.aliases : [];
              // 只有解析到具体剧集且资产是角色时才查有效绑定，口径与生产侧
              // `continuityResolver` 一致；查询失败降级成 unavailable 结构返回，不抛错。
              const effectiveBinding =
                episode && asset.type === "character"
                  ? resolveEffectiveCharacterBinding(
                      db,
                      {
                        projectId,
                        actor: "agent",
                        source: "agent_tool",
                        operationId: `read-binding:${episode.id}:${asset.id}`,
                      },
                      { scriptEpisodeId: episode.id, characterAssetId: asset.id },
                    )
                  : null;
              return {
                ...asset,
                aliases,
                ...(effectiveBinding === null
                  ? {}
                  : effectiveBinding.ok
                    ? { effectiveBinding: effectiveBinding.value }
                    : {
                        effectiveBinding: {
                          unavailable: true,
                          code: effectiveBinding.code,
                          message: effectiveBinding.message,
                        },
                      }),
              };
            });
        }
        case "derived_assets":
          return db
            .select()
            .from(derivedAssets)
            .where(eq(derivedAssets.projectId, projectId))
            .all();
        case "storyboards": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(storyboards)
            .where(
              episode
                ? and(
                    eq(storyboards.projectId, projectId),
                    eq(storyboards.scriptEpisodeId, episode.id),
                  )
                : eq(storyboards.projectId, projectId),
            )
            .orderBy(asc(storyboards.order))
            .all();
        }
        case "video_tracks": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(videoTracks)
            .where(
              episode
                ? and(
                    eq(videoTracks.projectId, projectId),
                    eq(videoTracks.scriptEpisodeId, episode.id),
                  )
                : eq(videoTracks.projectId, projectId),
            )
            .orderBy(asc(videoTracks.order))
            .all();
        }
        case "director_style":
          return db.select().from(directorStyles).all();
        case "genre_strategy":
          return db.select().from(genreStrategies).all();
        case "creative_memory":
          return db
            .select()
            .from(creativeMemory)
            .where(eq(creativeMemory.projectId, projectId))
            .all();
        case "text_matches":
          return readTextMatches(db, projectId, query);
        case "tasks":
          // 全量未过滤的历史会随项目寿命无限增长（见 capTaskRowsForAgentContext），
          // 这里只留下 Agent 还能施影响的：进行中的全部 + 最近结束的一段。
          return capTaskRowsForAgentContext(taskCenter.list(projectId));
        default:
          return { error: `Unknown state kind: ${kind}` };
      }
    },

    /**
     * 按 kind 写一段项目状态。成功返回 `{ ok, ... }`（含 `projectChange` 结果），失败返回
     * `{ error: code }`。`action` 先经 `stateAction` 收敛；行数组字段名随 kind 变化
     * （各分支用 `rowsFromData` 取），可以是 `rows`、`bios`、`entries`、`outlines` 等。
     */
    async write(kind, data, action, options) {
      // 同步复核紧邻真实写入，不能在审批检查和副作用之间让其他请求改掉目标作者态。
      if (options?.expectedApprovalVersion) {
        const current = describeWriteApproval(kind, data, action);
        if (current && "then" in current) return { error: "approval_assessment_failed" };
        if (current?.stateVersion !== options.expectedApprovalVersion) {
          return { error: "approval_replay" };
        }
      }
      const timestamp = now();
      const op = stateAction(action);
      // 骨架生成期间锁死来源（D-004）：novels/chapters/chapter_events 是骨架输入 hash 的一部分。
      if (kind === "novels" || kind === "chapters" || kind === "chapter_events") {
        const skeletonLock = skeletonSourceLockError(db, projectId);
        if (skeletonLock) return { error: skeletonLock };
      }
      switch (kind) {
        case "novels": {
          if (op === "delete") {
            const result = deleteNovels(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
            );
            if (!result.ok) return { error: result.code };
            return projectChangeResult(result.changes, { ok: true, count: result.value.count });
          }
          const rows = rowsFromData(data, "novels");
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: novels.id })
                .from(novels)
                .where(eq(novels.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                const chapterIds = tx
                  .select({ id: chapters.id })
                  .from(chapters)
                  .where(
                    and(eq(chapters.projectId, projectId), inArray(chapters.novelId, existingIds)),
                  )
                  .all()
                  .map((row) => row.id);
                if (chapterIds.length > 0)
                  tx.delete(chapterEvents)
                    .where(
                      and(
                        eq(chapterEvents.projectId, projectId),
                        inArray(chapterEvents.chapterId, chapterIds),
                      ),
                    )
                    .run();
                tx.delete(chapters)
                  .where(
                    and(eq(chapters.projectId, projectId), inArray(chapters.novelId, existingIds)),
                  )
                  .run();
                tx.delete(storyBible)
                  .where(
                    and(
                      eq(storyBible.projectId, projectId),
                      inArray(storyBible.novelId, existingIds),
                    ),
                  )
                  .run();
                tx.delete(novelMemory)
                  .where(
                    and(
                      eq(novelMemory.projectId, projectId),
                      inArray(novelMemory.novelId, existingIds),
                    ),
                  )
                  .run();
                tx.delete(novels)
                  .where(and(eq(novels.projectId, projectId), inArray(novels.id, existingIds)))
                  .run();
              }
              const ids: string[] = [];
              for (const row of rows) {
                const id = typeof row.id === "string" ? row.id : newId("nov");
                const existing = tx
                  .select()
                  .from(novels)
                  .where(and(eq(novels.projectId, projectId), eq(novels.id, id)))
                  .get();
                const values = {
                  title: String(row.title ?? existing?.title ?? UNTITLED_NOVEL),
                  author: String(row.author ?? existing?.author ?? ""),
                  sourcePath:
                    row.sourcePath === null
                      ? null
                      : row.sourcePath !== undefined
                        ? String(row.sourcePath)
                        : (existing?.sourcePath ?? null),
                  mode: String(row.mode ?? existing?.mode ?? "import"),
                  idea: String(row.idea ?? existing?.idea ?? ""),
                  styleId: String(row.styleId ?? existing?.styleId ?? ""),
                  setup:
                    row.setup && typeof row.setup === "object"
                      ? (row.setup as Record<string, unknown>)
                      : (existing?.setup ?? {}),
                  status: String(row.status ?? existing?.status ?? "draft"),
                };
                if (existing) {
                  updateNovel(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    id,
                    values,
                  );
                } else {
                  createNovel(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    { id, ...values, createdAt: timestamp },
                  );
                }
                ids.push(id);
              }
              return projectChangeResult([change("novels", projectId)], {
                ok: true,
                novelIds: ids,
              });
            });
          }
          const ids: string[] = [];
          for (const row of rows) {
            const id = typeof row.id === "string" ? row.id : newId("nov");
            const existing = db
              .select()
              .from(novels)
              .where(and(eq(novels.projectId, projectId), eq(novels.id, id)))
              .get();
            const values = {
              title: String(row.title ?? existing?.title ?? UNTITLED_NOVEL),
              author: String(row.author ?? existing?.author ?? ""),
              sourcePath:
                row.sourcePath === null
                  ? null
                  : row.sourcePath !== undefined
                    ? String(row.sourcePath)
                    : (existing?.sourcePath ?? null),
              mode: String(row.mode ?? existing?.mode ?? "import"),
              idea: String(row.idea ?? existing?.idea ?? ""),
              styleId: String(row.styleId ?? existing?.styleId ?? ""),
              setup:
                row.setup && typeof row.setup === "object"
                  ? (row.setup as Record<string, unknown>)
                  : (existing?.setup ?? {}),
              status: String(row.status ?? existing?.status ?? "draft"),
            };
            if (existing) {
              updateNovel(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                values,
              );
            } else {
              createNovel(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, ...values, createdAt: timestamp },
              );
            }
            ids.push(id);
          }
          return projectChangeResult([change("novels", projectId)], { ok: true, novelIds: ids });
        }
        case "story_bible": {
          if (op === "delete") {
            deleteStoryBible(db, {
              projectId,
              actor: "agent",
              source: "agent_tool",
              operationId: newId("op"),
            });
            return projectChangeResult([change("story_bible", projectId)], { ok: true });
          }
          const existing = db
            .select()
            .from(storyBible)
            .where(eq(storyBible.projectId, projectId))
            .get();
          const novelId =
            typeof data.novelId === "string"
              ? data.novelId
              : (existing?.novelId ??
                db
                  .select({ id: novels.id })
                  .from(novels)
                  .where(eq(novels.projectId, projectId))
                  .get()?.id);
          if (!novelId)
            return { error: "story_bible requires novelId or an existing project novel" };
          const values = {
            novelId,
            structured:
              data.structured && typeof data.structured === "object"
                ? (data.structured as Record<string, unknown>)
                : op === "replace"
                  ? {}
                  : (existing?.structured ?? {}),
            content: String(data.content ?? (op === "replace" ? "" : (existing?.content ?? ""))),
            state: String(data.state ?? existing?.state ?? "idle"),
            errorReason:
              data.errorReason === null
                ? null
                : data.errorReason !== undefined
                  ? String(data.errorReason)
                  : (existing?.errorReason ?? null),
            version: (existing?.version ?? 0) + 1,
            updatedAt: timestamp,
          };
          const bibleResult = upsertStoryBible(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            values,
          );
          if (!bibleResult.ok) return { error: bibleResult.code };
          return projectChangeResult([change("story_bible", projectId)], { ok: true });
        }
        case "novel_memory": {
          if (op === "delete") {
            deleteNovelMemory(db, {
              projectId,
              actor: "agent",
              source: "agent_tool",
              operationId: newId("op"),
            });
            return projectChangeResult([change("novel_memory", projectId)], { ok: true });
          }
          const existing = db
            .select()
            .from(novelMemory)
            .where(eq(novelMemory.projectId, projectId))
            .get();
          const novelId =
            typeof data.novelId === "string"
              ? data.novelId
              : (existing?.novelId ??
                db
                  .select({ id: novels.id })
                  .from(novels)
                  .where(eq(novels.projectId, projectId))
                  .get()?.id);
          if (!novelId)
            return { error: "novel_memory requires novelId or an existing project novel" };
          const values = {
            novelId,
            rollingSynopsis: String(
              data.rollingSynopsis ?? (op === "replace" ? "" : (existing?.rollingSynopsis ?? "")),
            ),
            keyFacts:
              data.keyFacts && typeof data.keyFacts === "object"
                ? (data.keyFacts as Record<string, unknown>)
                : op === "replace"
                  ? {}
                  : (existing?.keyFacts ?? {}),
            lastChapterIndex: Number(data.lastChapterIndex ?? existing?.lastChapterIndex ?? -1),
            tail: String(data.tail ?? (op === "replace" ? "" : (existing?.tail ?? ""))),
            version: (existing?.version ?? 0) + 1,
            updatedAt: timestamp,
          };
          const memoryResult = upsertNovelMemory(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            values,
          );
          if (!memoryResult.ok) return { error: memoryResult.code };
          return projectChangeResult([change("novel_memory", projectId)], { ok: true });
        }
        case "script_workspace": {
          if (op === "delete") {
            const k = typeof data.kind === "string" ? data.kind : null;
            deleteScriptWorkspaces(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              k ?? undefined,
            );
            return projectChangeResult(
              [change("script_workspace", projectId, k ? { workspaceKind: k } : {})],
              { ok: true },
            );
          }
          const k = String(data.kind ?? "");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy|clip_plan. Write episode scripts via kind=script_episode.",
            };
          }
          const content = String(data.content ?? "");
          const parsed = parseTaggedOutputs(content);
          const captured: Record<string, unknown> = {};
          if (parsed.storySkeleton) {
            captured.skeleton = saveAgentScriptWorkspace(
              db,
              projectId,
              "skeleton",
              parsed.storySkeleton,
            );
          }
          if (parsed.adaptationStrategy) {
            captured.strategy = saveAgentScriptWorkspace(
              db,
              projectId,
              "strategy",
              parsed.adaptationStrategy,
            );
          }
          if (Object.keys(captured).length > 0) {
            return { ok: true, routed: captured };
          }
          const structured =
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined;
          return saveAgentScriptWorkspace(db, projectId, k, content, structured);
        }
        case "production_workspace":
        case "episode_production_workspace": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode)
              return { error: "Pass scriptEpisodeId or episode to delete production workspace" };
            const k = typeof data.kind === "string" ? data.kind : null;
            deleteEpisodeWorkspaces(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              k ?? undefined,
            );
            return projectChangeResult(
              [
                change("episode_workspace", projectId, {
                  scriptEpisodeId: episode.id,
                  ...(k ? { workspaceKind: k } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const k = String(data.kind ?? "");
          if (!ProductionWorkspaceKind.safeParse(k).success) {
            return { error: `Unknown production workspace kind: ${k}` };
          }
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Production workspaces are scoped to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          const content = String(data.content ?? "");
          const workspaceResult = saveAgentEpisodeWorkspace(
            db,
            projectId,
            episode.id,
            k,
            content,
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined,
          );
          // `storyboard_table` 工作区文档现在只是给人看的 Markdown 副本。结构化分镜行
          // 一律经 schema 校验过的 `write_storyboard_rows` 工具写入（结构化输出迁移第三阶段），
          // 所以写这份文档不再派生或替换任何 `storyboards` 行。
          return workspaceResult;
        }
        case "script_episode": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode) return { error: "Script episode not found" };
            const count = deleteAgentScriptEpisodes(db, projectId, [episode.id]);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          const row = saveAgentScriptEpisode(db, projectId, data);
          return projectChangeResult(
            [projectChange("script_episodes", { projectId, scriptEpisodeId: row.id })],
            { ok: true, scriptEpisodeId: row.id, episode: row.episode, name: row.name },
          );
        }
        case "script_episodes": {
          if (op === "delete") {
            const ids = idsFromData(data, ["ids", "scriptEpisodeIds", "id", "scriptEpisodeId"]);
            const count = deleteAgentScriptEpisodes(db, projectId, ids);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existing = tx
                .select({ id: scriptEpisodes.id })
                .from(scriptEpisodes)
                .where(eq(scriptEpisodes.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existing.length > 0) {
                tx.delete(episodeProductionWorkspaces)
                  .where(
                    and(
                      eq(episodeProductionWorkspaces.projectId, projectId),
                      inArray(episodeProductionWorkspaces.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.delete(scriptEpisodeAssets)
                  .where(
                    and(
                      eq(scriptEpisodeAssets.projectId, projectId),
                      inArray(scriptEpisodeAssets.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.update(storyboards)
                  .set({ scriptEpisodeId: null })
                  .where(
                    and(
                      eq(storyboards.projectId, projectId),
                      inArray(storyboards.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.update(videoTracks)
                  .set({ scriptEpisodeId: null })
                  .where(
                    and(
                      eq(videoTracks.projectId, projectId),
                      inArray(videoTracks.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.delete(scriptEpisodes)
                  .where(
                    and(
                      eq(scriptEpisodes.projectId, projectId),
                      inArray(scriptEpisodes.id, existing),
                    ),
                  )
                  .run();
              }
              const episodes = Array.isArray(data.episodes) ? data.episodes : [data];
              const saved = (episodes as Record<string, unknown>[]).map((ep) =>
                saveAgentScriptEpisode(tx, projectId, ep),
              );
              return projectChangeResult(
                saved.map((row) =>
                  projectChange("script_episodes", { projectId, scriptEpisodeId: row.id }),
                ),
                {
                  ok: true,
                  episodes: saved.map((row) => ({
                    scriptEpisodeId: row.id,
                    episode: row.episode,
                    name: row.name,
                  })),
                },
              );
            });
          }
          const episodes = Array.isArray(data.episodes) ? data.episodes : [data];
          const saved = (episodes as Record<string, unknown>[]).map((ep) =>
            saveAgentScriptEpisode(db, projectId, ep),
          );
          return projectChangeResult(
            saved.map((row) =>
              projectChange("script_episodes", { projectId, scriptEpisodeId: row.id }),
            ),
            {
              ok: true,
              episodes: saved.map((row) => ({
                scriptEpisodeId: row.id,
                episode: row.episode,
                name: row.name,
              })),
            },
          );
        }
        case "script_episode_assets": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) return { error: "Pass scriptEpisodeId to link assets to an episode" };
          if (op === "delete" || op === "unlink") {
            const refs = toAssetRefs(
              data.assetIds ?? data.assets,
              String(data.assetKind ?? "asset"),
            );
            const result = unlinkEpisodeAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              refs.length > 0 ? refs : undefined,
            );
            if (!result.ok) return { error: result.code };
            return projectChangeResult(
              [
                change("assets", projectId, { scriptEpisodeId: episode.id }),
                change("derived_assets", projectId, { scriptEpisodeId: episode.id }),
              ],
              { ok: true },
            );
          }
          const refs = toAssetRefs(data.assetIds ?? data.assets, String(data.assetKind ?? "asset"));
          if (data.replace === true) {
            const result = replaceEpisodeAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              refs,
            );
            if (!result.ok) return { error: result.code };
          } else {
            for (const ref of refs) {
              const result = linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, ...ref },
              );
              if (!result.ok) return { error: result.code };
            }
          }
          return projectChangeResult(
            [
              projectChange("assets", { projectId, scriptEpisodeId: episode.id }),
              projectChange("derived_assets", { projectId, scriptEpisodeId: episode.id }),
            ],
            { ok: true, scriptEpisodeId: episode.id, count: refs.length },
          );
        }
        case "storyboards": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Storyboard rows belong to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          if (op === "delete") {
            const deleted = deleteStoryboards(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult(
              [change("storyboards", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          const rawRows = Array.isArray(data.rows) ? data.rows : [];
          if (rawRows.length === 0) return { error: "Provide rows: [...] to write storyboards" };
          const normalizedRows = normalizeAgentStoryboardRows(
            rawRows,
            data.storyboardSchemaVersion,
          );
          if (!normalizedRows.ok) {
            return {
              error: "invalid_storyboard_rows",
              code: "invalid_input",
              repairHints: normalizedRows.repairHints,
            };
          }
          const rows = normalizedRows.rows;
          // 整集写入（显式 replace，或模型新写一批不带 id 的行）会原子替换本集分镜，
          // 不留上一次更长抽取的残余；带 id 的行是定点 upsert，不动同集其他行。
          const written = writeStoryboards(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            episode,
            rows,
            shouldReplaceStoryboardSet(op, rows),
            taskCenter,
          );
          if (!written.ok) {
            return {
              error: written.code,
              message: written.message,
              ...(written.details && typeof written.details === "object" ? written.details : {}),
              repairHints:
                written.details &&
                typeof written.details === "object" &&
                "repairHints" in written.details
                  ? written.details.repairHints
                  : storyboardRelationRepairHints(written.message),
            };
          }
          const result = written.value;
          // 首建注入（设计缺口 #4）：每张写进库的分镜图提示词都交给标准服务重新生成，
          // 让它带上分镜技法技能、director_storyboard 风格段和有序的 `@图N` 引用契约。
          // 尽力而为，绝不因此让写入失败。行内资产引用此时已由上面的写入链挂好，
          // 引用闭包能解析；固定用「重新生成」，好把 Agent 写的临时提示词换成注入风格的版本。
          for (const storyboardId of result.storyboardIds) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "storyboard", id: storyboardId },
              { hasPrompt: true },
            );
          }
          return projectChangeResult(
            [projectChange("storyboards", { projectId, scriptEpisodeId: episode.id })],
            {
              ok: true,
              scriptEpisodeId: result.scriptEpisodeId,
              storyboardIds: result.storyboardIds,
              // D-319：规划警示（台词放不下、说话人缺参考、运镜重复…）供 Agent 读取并修分镜。
              planFindings: result.planFindings,
            },
          );
        }
        case "storyboard_assets": {
          const storyboardId = String(data.storyboardId ?? "");
          const row = storyboardId
            ? db
                .select()
                .from(storyboards)
                .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
                .get()
            : undefined;
          if (!row) return { error: `Storyboard not found: ${storyboardId}` };
          if (op === "delete" || op === "unlink") {
            const refs = toAssetRefs(data.assetIds ?? data.assets);
            if (refs.length === 0) {
              const cleared = replaceStoryboardAssetRefs(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                storyboardId,
                [],
              );
              if (!cleared.ok) return { error: cleared.code };
            } else {
              for (const ref of refs) {
                const unlinked = unlinkStoryboardAsset(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  storyboardId,
                  ref,
                );
                if (!unlinked.ok) return { error: unlinked.code };
              }
            }
            return projectChangeResult(
              [
                projectChange("storyboards", {
                  projectId,
                  ...(row.scriptEpisodeId ? { scriptEpisodeId: row.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const catalog = assetMentionCatalog(db, projectId);
          const resolved = resolveStoryboardAssetRefs(data, catalog);
          const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
          const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
          if (invalid.length > 0) {
            return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
          }
          const replaced = replaceStoryboardAssetRefs(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            storyboardId,
            refs,
          );
          if (!replaced.ok) return { error: replaced.code };
          return projectChangeResult(
            [
              projectChange("storyboards", {
                projectId,
                ...(row.scriptEpisodeId ? { scriptEpisodeId: row.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, storyboardId, count: refs.length },
          );
        }
        case "video_tracks": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Video tracks belong to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          if (op === "delete") {
            const deleted = deleteTracks(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult(
              [change("video_tracks", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const ids = tx
                .select({ id: videoTracks.id })
                .from(videoTracks)
                .where(
                  and(
                    eq(videoTracks.projectId, projectId),
                    eq(videoTracks.scriptEpisodeId, episode.id),
                  ),
                )
                .all()
                .map((row) => row.id);
              if (ids.length > 0) {
                tx.delete(videoCandidates)
                  .where(
                    and(
                      eq(videoCandidates.projectId, projectId),
                      inArray(videoCandidates.trackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTrackStoryboards)
                  .where(
                    and(
                      eq(videoTrackStoryboards.projectId, projectId),
                      inArray(videoTrackStoryboards.videoTrackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTrackReferences)
                  .where(
                    and(
                      eq(videoTrackReferences.projectId, projectId),
                      inArray(videoTrackReferences.videoTrackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTracks)
                  .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, ids)))
                  .run();
              }
              const tracks = Array.isArray(data.tracks)
                ? (data.tracks as Record<string, unknown>[])
                : [];
              if (tracks.length === 0)
                return { error: "Provide tracks: [...] to write video tracks" };
              const newIds: string[] = [];
              for (const [i, track] of tracks.entries()) {
                const existing =
                  typeof track.id === "string"
                    ? tx
                        .select()
                        .from(videoTracks)
                        .where(
                          and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, track.id)),
                        )
                        .get()
                    : undefined;
                const id = existing?.id ?? newId("trk");
                const storyboardIds = Array.isArray(track.storyboardIds)
                  ? (track.storyboardIds as string[])
                  : typeof track.storyboardId === "string"
                    ? [track.storyboardId]
                    : [];
                const written = existing
                  ? updateTrack(
                      tx,
                      { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                      id,
                      {
                        scriptEpisodeId: episode.id,
                        ...(track.order !== undefined ? { order: Number(track.order) } : {}),
                        ...(track.prompt !== undefined ? { prompt: String(track.prompt) } : {}),
                        ...(track.durationSec !== undefined
                          ? { durationSec: Number(track.durationSec) }
                          : {}),
                      },
                    )
                  : createTrack(
                      tx,
                      { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                      {
                        id,
                        scriptEpisodeId: episode.id,
                        order: Number(track.order ?? i),
                        storyboardId: storyboardIds[0] ?? null,
                        prompt: String(track.prompt ?? ""),
                        durationSec: Number(track.durationSec ?? 5),
                        createdAt: timestamp,
                        updatedAt: timestamp,
                      },
                    );
                if (!written.ok) return { error: written.code };
                if (storyboardIds.length > 0) {
                  const related = replaceTrackStoryboards(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    id,
                    storyboardIds,
                  );
                  if (!related.ok) return { error: related.code };
                }
                newIds.push(id);
              }
              return projectChangeResult(
                [projectChange("video_tracks", { projectId, scriptEpisodeId: episode.id })],
                { ok: true, scriptEpisodeId: episode.id, trackIds: newIds },
              );
            });
          }
          const tracks = Array.isArray(data.tracks)
            ? (data.tracks as Record<string, unknown>[])
            : [];
          if (tracks.length === 0) return { error: "Provide tracks: [...] to write video tracks" };
          const newIds: string[] = [];
          for (const [i, track] of tracks.entries()) {
            const existing =
              typeof track.id === "string"
                ? db
                    .select()
                    .from(videoTracks)
                    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, track.id)))
                    .get()
                : undefined;
            const id = existing?.id ?? newId("trk");
            const storyboardIds = Array.isArray(track.storyboardIds)
              ? (track.storyboardIds as string[])
              : typeof track.storyboardId === "string"
                ? [track.storyboardId]
                : [];
            const written = existing
              ? updateTrack(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  id,
                  {
                    scriptEpisodeId: episode.id,
                    ...(track.order !== undefined ? { order: Number(track.order) } : {}),
                    ...(track.prompt !== undefined ? { prompt: String(track.prompt) } : {}),
                    ...(track.durationSec !== undefined
                      ? { durationSec: Number(track.durationSec) }
                      : {}),
                  },
                )
              : createTrack(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  {
                    id,
                    scriptEpisodeId: episode.id,
                    order: Number(track.order ?? i),
                    storyboardId: storyboardIds[0] ?? null,
                    prompt: String(track.prompt ?? ""),
                    durationSec: Number(track.durationSec ?? 5),
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  },
                );
            if (!written.ok) return { error: written.code };
            if (storyboardIds.length > 0) {
              const related = replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                storyboardIds,
              );
              if (!related.ok) return { error: related.code };
            }
            newIds.push(id);
          }
          return projectChangeResult(
            [projectChange("video_tracks", { projectId, scriptEpisodeId: episode.id })],
            { ok: true, scriptEpisodeId: episode.id, trackIds: newIds },
          );
        }
        case "video_track_storyboards": {
          const videoTrackId = String(data.videoTrackId ?? "");
          const track = videoTrackId
            ? db
                .select()
                .from(videoTracks)
                .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
                .get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const storyboardIds = Array.isArray(data.storyboardIds)
              ? (data.storyboardIds as string[])
              : [];
            if (storyboardIds.length === 0) {
              replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                [],
              );
            } else {
              const remaining = db
                .select({ storyboardId: videoTrackStoryboards.storyboardId })
                .from(videoTrackStoryboards)
                .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
                .orderBy(asc(videoTrackStoryboards.order))
                .all()
                .map((row) => row.storyboardId)
                .filter((id) => !storyboardIds.includes(id));
              replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                remaining,
              );
            }
            return projectChangeResult(
              [
                projectChange("video_tracks", {
                  projectId,
                  ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const storyboardIds = Array.isArray(data.storyboardIds)
            ? (data.storyboardIds as string[])
            : [];
          const related = replaceTrackStoryboards(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            videoTrackId,
            storyboardIds,
          );
          if (!related.ok) return { error: related.code };
          return projectChangeResult(
            [
              projectChange("video_tracks", {
                projectId,
                ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, videoTrackId, count: storyboardIds.length },
          );
        }
        case "video_track_references": {
          const videoTrackId = String(data.videoTrackId ?? "");
          const track = videoTrackId
            ? db
                .select()
                .from(videoTracks)
                .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
                .get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const refs = Array.isArray(data.references)
              ? (data.references as Record<string, unknown>[])
              : [];
            if (refs.length === 0) {
              replaceTrackReferences(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                [],
              );
            } else {
              const remaining = db
                .select()
                .from(videoTrackReferences)
                .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
                .orderBy(asc(videoTrackReferences.order))
                .all()
                .filter(
                  (current) =>
                    !refs.some(
                      (ref) =>
                        ref.sourceKind === current.sourceKind && ref.sourceId === current.sourceId,
                    ),
                )
                .map((ref) => ({
                  sourceKind: ref.sourceKind,
                  sourceId: ref.sourceId,
                  role: ref.role,
                }));
              replaceTrackReferences(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                remaining,
              );
            }
            return projectChangeResult(
              [
                projectChange("video_tracks", {
                  projectId,
                  ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const refs = Array.isArray(data.references)
            ? (data.references as Record<string, unknown>[])
                .filter((r) => typeof r.sourceKind === "string" && typeof r.sourceId === "string")
                .map((r) => ({
                  sourceKind: String(r.sourceKind),
                  sourceId: String(r.sourceId),
                  role: r.role !== undefined ? String(r.role) : undefined,
                }))
            : [];
          const related = replaceTrackReferences(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            videoTrackId,
            refs,
          );
          if (!related.ok) return { error: related.code };
          return projectChangeResult(
            [
              projectChange("video_tracks", {
                projectId,
                ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, videoTrackId, count: refs.length },
          );
        }
        case "assets": {
          if (op === "delete") {
            const deleted = deleteAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data, ["ids", "assetIds", "id", "assetId"]),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult(
              [change("assets", projectId), change("derived_assets", projectId)],
              {
                ok: true,
                count,
              },
            );
          }
          const rows = Array.isArray(data.assets)
            ? (data.assets as Record<string, unknown>[])
            : [data];
          const episode = resolveEpisode(db, projectId, data);
          const ids: string[] = [];
          const createdAssets: { id: string; hasPrompt: boolean }[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            if (!name) continue;
            const existing = db
              .select()
              .from(assets)
              .where(and(eq(assets.projectId, projectId), eq(assets.name, name)))
              .get();
            const id = existing?.id ?? newId("ast");
            const type = String(row.type ?? existing?.type ?? "character");
            const description =
              row.description !== undefined
                ? String(row.description)
                : (existing?.description ?? "");
            const rawPrompt =
              row.prompt !== undefined ? String(row.prompt) : (existing?.prompt ?? "");
            const prompt = rawPrompt;
            if (existing) {
              updateAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                { type, description, prompt },
              );
            } else {
              const created = createAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, type, name, description, prompt },
              );
              if (!created.ok) return { error: created.code };
              createdAssets.push({ id, hasPrompt: prompt.trim().length > 0 });
            }
            if (episode) {
              linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, assetId: id, assetKind: "asset" },
              );
            }
            ids.push(id);
          }
          // 首建注入（设计缺口 #2/#3）：新建资产都经标准服务再生成一次提示词，
          // 让首个提示词带上项目风格段；尽力而为，绝不因此让写入失败。
          for (const created of createdAssets) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "asset", id: created.id },
              { hasPrompt: created.hasPrompt },
            );
          }
          return projectChangeResult(
            [
              projectChange("assets", {
                projectId,
                ...(episode ? { scriptEpisodeId: episode.id } : {}),
              }),
            ],
            { ok: true, assetIds: ids, ...(episode ? { scriptEpisodeId: episode.id } : {}) },
          );
        }
        case "derived_assets": {
          if (op === "delete") {
            const deleted = deleteDerivedAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data, ["ids", "derivedAssetIds", "id", "derivedAssetId"]),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult([change("derived_assets", projectId)], { ok: true, count });
          }
          const rows = Array.isArray(data.derivedAssets)
            ? (data.derivedAssets as Record<string, unknown>[])
            : [data];
          const episode = resolveEpisode(db, projectId, data);
          const ids: string[] = [];
          const createdDerived: { id: string; hasPrompt: boolean }[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            let baseAssetId = typeof row.baseAssetId === "string" ? row.baseAssetId : "";
            if (!baseAssetId && typeof row.baseAssetName === "string") {
              baseAssetId =
                db
                  .select({ id: assets.id })
                  .from(assets)
                  .where(and(eq(assets.projectId, projectId), eq(assets.name, row.baseAssetName)))
                  .get()?.id ?? "";
            }
            if (!name || !baseAssetId) continue;
            const baseAsset = db
              .select()
              .from(assets)
              .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
              .get();
            if (!baseAsset) continue;
            const existing = db
              .select()
              .from(derivedAssets)
              .where(and(eq(derivedAssets.baseAssetId, baseAssetId), eq(derivedAssets.name, name)))
              .get();
            const id = existing?.id ?? newId("dst");
            const usageScenario =
              row.usageScenario !== undefined
                ? String(row.usageScenario)
                : (existing?.usageScenario ?? "");
            const rawPrompt =
              row.prompt !== undefined ? String(row.prompt) : (existing?.prompt ?? "");
            const prompt = rawPrompt;
            if (existing) {
              updateDerivedAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                {
                  ...(row.kind !== undefined ? { kind: String(row.kind) } : {}),
                  prompt,
                  usageScenario,
                },
              );
            } else {
              const created = deriveAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, baseAssetId, kind: String(row.kind ?? "other"), name, prompt, usageScenario },
              );
              if (!created.ok) return { error: created.code };
              createdDerived.push({ id, hasPrompt: prompt.trim().length > 0 });
            }
            if (episode) {
              linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, assetId: id, assetKind: "derived_asset" },
              );
            }
            ids.push(id);
          }
          // 首建注入（设计缺口 #3）：新建衍生资产同样经标准服务生成首个提示词，
          // 让它带上衍生风格段；尽力而为，绝不因此让写入失败。
          for (const created of createdDerived) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "derived_asset", id: created.id },
              { hasPrompt: created.hasPrompt },
            );
          }
          return projectChangeResult(
            [
              projectChange("derived_assets", {
                projectId,
                ...(episode ? { scriptEpisodeId: episode.id } : {}),
              }),
            ],
            {
              ok: true,
              derivedAssetIds: ids,
              ...(episode ? { scriptEpisodeId: episode.id } : {}),
            },
          );
        }
        case "chapter_events": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const deleted = deleteChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              {
                ids,
                chapterId: typeof data.chapterId === "string" ? data.chapterId : undefined,
              },
            );
            if (!deleted.ok) return { error: deleted.code };
            return projectChangeResult([change("chapter_events", projectId)], {
              ok: true,
              count: deleted.value.count,
            });
          }
          const events = Array.isArray(data.events) ? data.events : [data];
          const inputs = (events as Record<string, unknown>[]).map((event, index) => ({
            ...event,
            chapterId: String(event.chapterId ?? data.chapterId ?? ""),
            coreEvent: String(event.coreEvent ?? ""),
            order:
              typeof event.order === "number" ? event.order : op === "replace" ? index : undefined,
          }));
          let ids: string[];
          if (op === "replace" && typeof data.chapterId === "string") {
            const result = replaceChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { chapterId: data.chapterId },
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
          } else if (op === "replace") {
            const result = replaceChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              {},
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
          } else {
            const result = upsertChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
          }
          return projectChangeResult([change("chapter_events", projectId)], {
            ok: true,
            count: events.length,
            eventIds: ids,
          });
        }
        case "chapters": {
          if (op === "delete") {
            const count = deleteChapterRows(db, projectId, idsFromData(data));
            return projectChangeResult([change("chapters", projectId)], { ok: true, count });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existing = tx
                .select({ id: chapters.id })
                .from(chapters)
                .where(eq(chapters.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existing.length > 0) {
                tx.delete(chapterEvents)
                  .where(
                    and(
                      eq(chapterEvents.projectId, projectId),
                      inArray(chapterEvents.chapterId, existing),
                    ),
                  )
                  .run();
                tx.delete(chapters)
                  .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, existing)))
                  .run();
              }
              const rows = rowsFromData(data, "chapters");
              const ids: string[] = [];
              for (const [i, row] of rows.entries()) {
                const id = typeof row.id === "string" ? row.id : newId("chp");
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(chapters)
                        .where(and(eq(chapters.projectId, projectId), eq(chapters.id, row.id)))
                        .get()
                    : typeof row.index === "number" && typeof row.novelId === "string"
                      ? tx
                          .select()
                          .from(chapters)
                          .where(
                            and(
                              eq(chapters.projectId, projectId),
                              eq(chapters.novelId, row.novelId),
                              eq(chapters.index, row.index),
                            ),
                          )
                          .get()
                      : undefined;
                const chapterId = existing?.id ?? id;
                const content = String(row.content ?? existing?.content ?? "");
                const values = {
                  novelId: String(row.novelId ?? existing?.novelId ?? ""),
                  projectId,
                  index: Number(row.index ?? existing?.index ?? i),
                  title: String(row.title ?? existing?.title ?? `Chapter ${i + 1}`),
                  content,
                  wordCount: Number(row.wordCount ?? wordCount(content)),
                  outline: String(row.outline ?? existing?.outline ?? ""),
                  summary: String(row.summary ?? existing?.summary ?? ""),
                  writeState: String(row.writeState ?? existing?.writeState ?? "idle"),
                  writeError:
                    row.writeError === null
                      ? null
                      : row.writeError !== undefined
                        ? String(row.writeError)
                        : (existing?.writeError ?? null),
                  eventState: String(row.eventState ?? existing?.eventState ?? "idle"),
                  eventError:
                    row.eventError === null
                      ? null
                      : row.eventError !== undefined
                        ? String(row.eventError)
                        : (existing?.eventError ?? null),
                };
                if (!values.novelId) return { error: "chapters require novelId" };
                if (existing)
                  updateChapter(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    chapterId,
                    values,
                  );
                else
                  appendChapters(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    values.novelId,
                    [{ id: chapterId, ...values }],
                  );
                ids.push(chapterId);
              }
              return projectChangeResult(
                ids.map((id) => change("chapters", projectId, { objectId: id })),
                { ok: true, chapterIds: ids },
              );
            });
          }
          const rows = rowsFromData(data, "chapters");
          const ids: string[] = [];
          for (const [i, row] of rows.entries()) {
            const id = typeof row.id === "string" ? row.id : newId("chp");
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(chapters)
                    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, row.id)))
                    .get()
                : typeof row.index === "number" && typeof row.novelId === "string"
                  ? db
                      .select()
                      .from(chapters)
                      .where(
                        and(
                          eq(chapters.projectId, projectId),
                          eq(chapters.novelId, row.novelId),
                          eq(chapters.index, row.index),
                        ),
                      )
                      .get()
                  : undefined;
            const chapterId = existing?.id ?? id;
            const content = String(row.content ?? existing?.content ?? "");
            const values = {
              novelId: String(row.novelId ?? existing?.novelId ?? ""),
              projectId,
              index: Number(row.index ?? existing?.index ?? i),
              title: String(row.title ?? existing?.title ?? `Chapter ${i + 1}`),
              content,
              wordCount: Number(row.wordCount ?? wordCount(content)),
              outline: String(row.outline ?? existing?.outline ?? ""),
              summary: String(row.summary ?? existing?.summary ?? ""),
              writeState: String(row.writeState ?? existing?.writeState ?? "idle"),
              writeError:
                row.writeError === null
                  ? null
                  : row.writeError !== undefined
                    ? String(row.writeError)
                    : (existing?.writeError ?? null),
              eventState: String(row.eventState ?? existing?.eventState ?? "idle"),
              eventError:
                row.eventError === null
                  ? null
                  : row.eventError !== undefined
                    ? String(row.eventError)
                    : (existing?.eventError ?? null),
            };
            if (!values.novelId) return { error: "chapters require novelId" };
            if (existing)
              updateChapter(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                chapterId,
                values,
              );
            else
              appendChapters(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                values.novelId,
                [{ id: chapterId, ...values }],
              );
            ids.push(chapterId);
          }
          return projectChangeResult(
            ids.map((id) => change("chapters", projectId, { objectId: id })),
            { ok: true, chapterIds: ids },
          );
        }
        case "character_bios": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const deleted = deleteCharacterBios(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("character_bios", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: characterBios.id })
                .from(characterBios)
                .where(eq(characterBios.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(characterBios)
                  .where(
                    and(
                      eq(characterBios.projectId, projectId),
                      inArray(characterBios.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "bios");
              const ids: string[] = [];
              for (const row of rows) {
                const name = String(row.name ?? "").trim();
                if (!name) continue;
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(characterBios)
                        .where(
                          and(eq(characterBios.projectId, projectId), eq(characterBios.id, row.id)),
                        )
                        .get()
                    : tx
                        .select()
                        .from(characterBios)
                        .where(
                          and(eq(characterBios.projectId, projectId), eq(characterBios.name, name)),
                        )
                        .get();
                const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("bio"));
                const values = {
                  projectId,
                  name,
                  gender: String(row.gender ?? existing?.gender ?? ""),
                  age: String(row.age ?? existing?.age ?? ""),
                  identity: String(row.identity ?? existing?.identity ?? ""),
                  personality: String(row.personality ?? existing?.personality ?? ""),
                  appearance: String(row.appearance ?? existing?.appearance ?? ""),
                  arc: String(row.arc ?? existing?.arc ?? ""),
                  speechStyle: String(row.speechStyle ?? existing?.speechStyle ?? ""),
                  bio: String(row.bio ?? existing?.bio ?? ""),
                };
                upsertCharacterBio(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("character_bios", projectId)], {
                ok: true,
                bioIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "bios");
          const ids: string[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            if (!name) continue;
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(characterBios)
                    .where(
                      and(eq(characterBios.projectId, projectId), eq(characterBios.id, row.id)),
                    )
                    .get()
                : db
                    .select()
                    .from(characterBios)
                    .where(
                      and(eq(characterBios.projectId, projectId), eq(characterBios.name, name)),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("bio"));
            const values = {
              projectId,
              name,
              gender: String(row.gender ?? existing?.gender ?? ""),
              age: String(row.age ?? existing?.age ?? ""),
              identity: String(row.identity ?? existing?.identity ?? ""),
              personality: String(row.personality ?? existing?.personality ?? ""),
              appearance: String(row.appearance ?? existing?.appearance ?? ""),
              arc: String(row.arc ?? existing?.arc ?? ""),
              speechStyle: String(row.speechStyle ?? existing?.speechStyle ?? ""),
              bio: String(row.bio ?? existing?.bio ?? ""),
            };
            upsertCharacterBio(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
            ids.push(id);
          }
          return projectChangeResult([change("character_bios", projectId)], {
            ok: true,
            bioIds: ids,
          });
        }
        case "worldbuilding": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const deleted = deleteWorldbuilding(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("worldbuilding", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: worldbuilding.id })
                .from(worldbuilding)
                .where(eq(worldbuilding.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(worldbuilding)
                  .where(
                    and(
                      eq(worldbuilding.projectId, projectId),
                      inArray(worldbuilding.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "entries");
              const ids: string[] = [];
              for (const row of rows) {
                const title = String(row.title ?? "").trim();
                if (!title) continue;
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(worldbuilding)
                        .where(
                          and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.id, row.id)),
                        )
                        .get()
                    : tx
                        .select()
                        .from(worldbuilding)
                        .where(
                          and(
                            eq(worldbuilding.projectId, projectId),
                            eq(worldbuilding.title, title),
                          ),
                        )
                        .get();
                const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("wld"));
                const values = {
                  projectId,
                  title,
                  category: String(row.category ?? existing?.category ?? "general"),
                  content: String(row.content ?? existing?.content ?? ""),
                  updatedAt: timestamp,
                };
                upsertWorldbuilding(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("worldbuilding", projectId)], {
                ok: true,
                worldIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "entries");
          const ids: string[] = [];
          for (const row of rows) {
            const title = String(row.title ?? "").trim();
            if (!title) continue;
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(worldbuilding)
                    .where(
                      and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.id, row.id)),
                    )
                    .get()
                : db
                    .select()
                    .from(worldbuilding)
                    .where(
                      and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.title, title)),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("wld"));
            const values = {
              projectId,
              title,
              category: String(row.category ?? existing?.category ?? "general"),
              content: String(row.content ?? existing?.content ?? ""),
              updatedAt: timestamp,
            };
            upsertWorldbuilding(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
            ids.push(id);
          }
          return projectChangeResult([change("worldbuilding", projectId)], {
            ok: true,
            worldIds: ids,
          });
        }
        case "episode_outlines": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const deleted = deleteEpisodeOutlines(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("episode_outlines", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: episodeOutlines.id })
                .from(episodeOutlines)
                .where(eq(episodeOutlines.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(episodeOutlines)
                  .where(
                    and(
                      eq(episodeOutlines.projectId, projectId),
                      inArray(episodeOutlines.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "outlines");
              const ids: string[] = [];
              for (const row of rows) {
                const episode = Number(row.episode ?? 1);
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(episodeOutlines)
                        .where(
                          and(
                            eq(episodeOutlines.projectId, projectId),
                            eq(episodeOutlines.id, row.id),
                          ),
                        )
                        .get()
                    : tx
                        .select()
                        .from(episodeOutlines)
                        .where(
                          and(
                            eq(episodeOutlines.projectId, projectId),
                            eq(episodeOutlines.episode, episode),
                          ),
                        )
                        .get();
                const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("eol"));
                const values = {
                  projectId,
                  episode,
                  title: String(row.title ?? existing?.title ?? ""),
                  summary: String(row.summary ?? existing?.summary ?? ""),
                  hook: String(row.hook ?? existing?.hook ?? ""),
                  paywallPoint: Boolean(row.paywallPoint ?? existing?.paywallPoint ?? false),
                  coveredEventIds: Array.isArray(row.coveredEventIds)
                    ? (row.coveredEventIds as string[])
                    : (existing?.coveredEventIds ?? []),
                  durationSec: Number(row.durationSec ?? existing?.durationSec ?? 0),
                };
                upsertEpisodeOutline(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("episode_outlines", projectId)], {
                ok: true,
                outlineIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "outlines");
          const ids: string[] = [];
          for (const row of rows) {
            const episode = Number(row.episode ?? 1);
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(episodeOutlines)
                    .where(
                      and(eq(episodeOutlines.projectId, projectId), eq(episodeOutlines.id, row.id)),
                    )
                    .get()
                : db
                    .select()
                    .from(episodeOutlines)
                    .where(
                      and(
                        eq(episodeOutlines.projectId, projectId),
                        eq(episodeOutlines.episode, episode),
                      ),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("eol"));
            const values = {
              projectId,
              episode,
              title: String(row.title ?? existing?.title ?? ""),
              summary: String(row.summary ?? existing?.summary ?? ""),
              hook: String(row.hook ?? existing?.hook ?? ""),
              paywallPoint: Boolean(row.paywallPoint ?? existing?.paywallPoint ?? false),
              coveredEventIds: Array.isArray(row.coveredEventIds)
                ? (row.coveredEventIds as string[])
                : (existing?.coveredEventIds ?? []),
              durationSec: Number(row.durationSec ?? existing?.durationSec ?? 0),
            };
            upsertEpisodeOutline(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
            ids.push(id);
          }
          return projectChangeResult([change("episode_outlines", projectId)], {
            ok: true,
            outlineIds: ids,
          });
        }
        case "creative_memory": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const deleted = deleteCreativeMemory(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("creative_memory", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          createCreativeMemory(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            {
              kind: String(data.kind ?? "project_setting"),
              title: String(data.title ?? "untitled"),
              content: JSON.stringify(data),
            },
          );
          return projectChangeResult([change("creative_memory", projectId)], { ok: true });
        }
        case "text_replacement": {
          // Agent 只开放替换；撤销与其他动作一律不支持（撤销只给用户界面）。
          if (op !== "replace") return { error: "unsupported_action" };
          return writeTextReplacement(db, projectId, data);
        }
        default:
          return { error: `Write not supported for kind: ${kind}` };
      }
    },

    /**
     * 在创意记忆正文里按子串搜，最多 20 条。上限是为了不让整个记忆库进上下文；
     * 只按 projectId 隔离，不分 kind，也不排序。
     */
    async searchMemory(query) {
      return db
        .select()
        .from(creativeMemory)
        .where(
          and(eq(creativeMemory.projectId, projectId), like(creativeMemory.content, `%${query}%`)),
        )
        .limit(20)
        .all();
    },

    /**
     * Agent 发起一次生成任务。
     *
     * 先过入口守卫 `assertTaskCreatable`（entrypoint 为 `agent_tool`），退役类型与错入口的类型
     * 在这里被挡掉。`chapter_writing` 交给 `novelTasks` 的排队函数（可带 `chain` 与改写指令）；
     * 四类生成任务要先过 `admitGenerationConsumer` 的连续性准入，未就绪时返回稳定错误码和
     * admission 事实，由模型转述给用户去确认。
     * 模型由 `defaultModelRefForTaskType` 解析；`payload` 再合并连续性计划与场景工作流绑定。
     * 幂等由 `createOrReuseActive` 保证：同一目标已有活动任务时复用并回 `reused: true`。
     */
    async createTask(input) {
      const type = input.type as TaskType;
      const policy = assertTaskCreatable({ type, entrypoint: "agent_tool" });
      if (!policy.ok) return { error: policy.error };
      const relatedObject = (input.relatedObject as { kind: string; id: string } | null) ?? null;
      const payload = (input.payload as Record<string, unknown>) ?? {};
      let continuityPayload: Record<string, unknown> = {};
      if (type === "chapter_writing" && relatedObject?.kind === "chapter") {
        const instruction =
          typeof payload.instruction === "string" ? payload.instruction : undefined;
        assertChapterWritingAllowed(db, projectId, [relatedObject.id], instruction);
        const chapter = db
          .select({
            id: chapters.id,
            novelId: chapters.novelId,
            title: chapters.title,
            index: chapters.index,
          })
          .from(chapters)
          .where(and(eq(chapters.projectId, projectId), eq(chapters.id, relatedObject.id)))
          .get();
        if (!chapter) return { error: "chapter_not_found" };
        const result = enqueueChapterWritingResult(db, taskCenter, projectId, {
          id: chapter.id,
          novelId: chapter.novelId,
          title: chapter.title,
          index: chapter.index,
          chain: Boolean(payload.chain),
          instruction,
        });
        return projectChangeResult([projectChange("tasks", { projectId })], {
          taskId: result.task.id,
          state: result.task.state,
          reused: result.reused,
        });
      }
      const continuityTarget =
        type === "asset_image_generation" && relatedObject?.kind === "asset"
          ? { kind: "asset" as const, assetId: relatedObject.id }
          : type === "derived_asset_generation" && relatedObject?.kind === "derived_asset"
            ? { kind: "derived_asset" as const, derivedAssetId: relatedObject.id }
            : type === "storyboard_image_generation" && relatedObject?.kind === "storyboard"
              ? { kind: "storyboard" as const, storyboardId: relatedObject.id }
              : type === "video_generation" && relatedObject?.kind === "video_track"
                ? { kind: "video_track" as const, videoTrackId: relatedObject.id }
                : null;
      if (
        type === "asset_image_generation" ||
        type === "derived_asset_generation" ||
        type === "storyboard_image_generation" ||
        type === "video_generation"
      ) {
        if (!continuityTarget) return { error: "continuity_unavailable" };
        const confirmed = payload.confirmation as
          | { confirmed?: unknown; actor?: unknown; reason?: unknown }
          | undefined;
        const admission = admitGenerationConsumer(db, {
          projectId,
          target: continuityTarget,
          confirmed: confirmed?.confirmed,
          actor: confirmed?.actor,
          reason: confirmed?.reason,
        });
        if (!admission.ok) return { error: admission.code };
        if (admission.value.decision !== "ready") {
          return { error: admission.value.errorCode, admission: admission.value };
        }
        if (admission.value.identityPlan) {
          continuityPayload = { assetGenerationPlan: admission.value.identityPlan };
        }
      }
      const explicitModel =
        typeof input.model === "string" && input.model.trim() ? input.model : null;
      const taskModelKind = modelKindForTask({
        type,
        relatedObjectKind: relatedObject?.kind,
      });
      const workflowBinding = resolveProjectTaskBinding(db, projectId, {
        type,
        relatedObjectKind: relatedObject?.kind,
        // 场景能力绑定的 providerKinds 只有四类；语音识别任务不参与节点绑定。
        providerKind: taskModelKind === "transcription" ? null : taskModelKind,
      });
      const result = taskCenter.createOrReuseActive({
        projectId,
        type,
        relatedObject,
        model: defaultModelRefForTaskType(db, projectId, type, explicitModel, relatedObject?.kind),
        description: String(input.description ?? ""),
        payload: { ...payload, ...continuityPayload, ...workflowBinding },
      });
      return projectChangeResult([projectChange("tasks", { projectId })], {
        taskId: result.task.id,
        state: result.task.state,
        reused: result.reused,
      });
    },

    /** 请求标准提示词服务重写某个对象的提示词，走任务队列，返回任务 id 与状态。 */
    async generateObjectPrompt(input) {
      const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, input);
      return projectChangeResult([projectChange("tasks", { projectId })], {
        taskId: result.task.id,
        state: result.task.state,
        reused: result.reused,
      });
    },

    /** 取消一个任务；不属于本项目时返回 `not_found`，不泄露其他项目的任务是否存在。 */
    async cancelTask(taskId) {
      const task = taskCenter.get(taskId);
      if (!task || task.projectId !== projectId) return { error: "not_found" };
      taskCenter.cancel(taskId);
      const updated = taskCenter.get(taskId);
      return { taskId, state: updated?.state ?? task.state };
    },

    /** 取消本项目所有进行中的任务，返回取消数量。 */
    async cancelAllTasks() {
      return taskCenter.cancelAll(projectId);
    },

    /**
     * 从聊天正文里自动捕获技能用 XML 标签包起来的产物。技能把要长期保留的文档包在标签里
     * （`<storySkeleton>`、`<adaptationStrategy>`、`<scriptItem name="…">`、`<scriptPlan>`）；
     * 会话把每条助手消息都过一遍这里，模型不调 `write_project_state` 时文档也不会丢。
     *
     * 集级文档的归属见 `resolveCaptureEpisode`，判不准就跳过这次捕获。
     * 分镜行不在这里捕获——只走 schema 校验过的 `write_storyboard_rows` 工具。
     */
    async captureStructured(text, context) {
      const parsed = parseTaggedOutputs(text);
      const captured: Record<string, unknown> = {};

      if (parsed.storySkeleton) {
        captured.storySkeleton = saveAgentScriptWorkspace(
          db,
          projectId,
          "skeleton",
          parsed.storySkeleton,
        );
      }
      if (parsed.adaptationStrategy) {
        captured.adaptationStrategy = saveAgentScriptWorkspace(
          db,
          projectId,
          "strategy",
          parsed.adaptationStrategy,
        );
      }
      if (parsed.scriptItems.length > 0) {
        const rows = parsed.scriptItems.map((item) => {
          const row = saveAgentScriptEpisode(db, projectId, {
            name: item.name,
            content: item.content,
            ...(item.episode !== null ? { episode: item.episode } : {}),
          });
          return { scriptEpisodeId: row.id, episode: row.episode, name: row.name };
        });
        captured.scriptEpisodes = projectChangeResult(
          rows.map((row) =>
            projectChange("script_episodes", {
              projectId,
              scriptEpisodeId: row.scriptEpisodeId,
            }),
          ),
          { episodes: rows },
        );
      }

      // 集级文档：目标集来自标签属性或用户文本/界面信号；没有信号时只有全项目唯一一集才写，
      // 判不出来就跳过这次捕获（不再退回「最近更新的一集」）。
      const episodeScoped: {
        kind: string;
        block: { attrs: Record<string, string>; content: string };
      }[] = [];
      if (parsed.scriptPlan)
        episodeScoped.push({ kind: "shooting_plan", block: parsed.scriptPlan });
      for (const { kind, block } of episodeScoped) {
        const inferredRef = inferEpisodeCaptureRef(
          block.attrs,
          context?.userText,
          context?.scriptEpisodeId,
        );
        const target = resolveCaptureEpisode(db, projectId, inferredRef);
        if (target) {
          captured[kind] = saveAgentEpisodeWorkspace(db, projectId, target.id, kind, block.content);
        }
      }

      // 分镜镜头不再从聊天正文捕获，只经 schema 校验过的 `write_storyboard_rows` 工具写入
      // （结构化输出迁移第三阶段）；旧的 `<storyboardTable>` / `<storyboardItem>` 捕获路径已退役。
      return captured;
    },
  };
}

// ── 会话生命周期、恢复与 transcript 持久化 ──────────────────────────

/**
 * 取会话时项目对不上，或会话不存在/已删除时抛的错。
 * `code` 固定为 `agent_session_not_found`；路由把它统一映射成 404 `not_found`。
 * 不区分「不存在」与「属于别的项目」，避免泄露其他项目有哪些会话 id。
 */
export class AgentSessionNotFoundError extends Error {
  readonly code = "agent_session_not_found";

  constructor() {
    super("agent_session_not_found");
    this.name = "AgentSessionNotFoundError";
  }
}

/**
 * 取（必要时建）一个活的 `AgentSession`。
 *
 * `sessionId` 给出时：命中进程内缓存直接用；否则按落库行恢复；两者都没有就抛
 * `AgentSessionNotFoundError`（不会凭空造出模型没见过的会话）。
 * `sessionId` 省略时：用项目的当前会话，没有则退回最近更新的一个；都没有就用新 id 建一个
 * 内存会话——此时还没有落库，要等 `saveAgentSession` 才写行。
 * 命中缓存的会话如果属于别的项目，同样抛 `AgentSessionNotFoundError`。
 */
export function getAgentSession(
  projectId: string,
  sessionId?: string | null,
): { session: AgentSession; idle: IdleManager } {
  const persisted = resolveAgentSessionRow(projectId, sessionId);
  if (sessionId) {
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.session.projectId !== projectId) throw new AgentSessionNotFoundError();
      return existing;
    }
    if (!persisted) throw new AgentSessionNotFoundError();
  }

  const resolvedSessionId = persisted?.id ?? newId("ses");
  const existing = sessions.get(resolvedSessionId);
  if (existing) {
    if (existing.session.projectId !== projectId) throw new AgentSessionNotFoundError();
    return existing;
  }

  const entry = createProjectAgentSession(projectId, resolvedSessionId, persisted);
  sessions.set(entry.session.sessionId, entry);
  return entry;
}

/** 生产工具注册 owner；执行时只使用可信 ToolContext，供宿主与隔离集成测试共用。 */
export function registerProductionAgentTools(
  tools: ReturnType<typeof buildAgentToolRegistry>,
): void {
  // 注册直接调 E 命令层的生产工具（设计 C-04），Agent 由此能走制作流水线：
  // `create_run` 起一次生产运行；`submit_action` 暂停/恢复/取消，其中 cancel 需人工批准
  // （策略版本 production-control-v1）；`resolve_decision` 代用户回答待决事项，答案必须
  // 来自用户明示，工具描述里禁止模型自造。
  tools.register({
    name: "create_run",
    description:
      "Start a new production run for the current project. The run tracks plan, deliverables, budget, events and decisions through its lifecycle. Returns the run id.",
    parameters: z.object({
      planId: z.string(),
      planRevision: z.number().int().nonnegative(),
      deliverableIds: z.array(z.string()).default([]),
      executionMode: z.enum(["auto", "preview", "interactive"]).default("interactive"),
      requestId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const { db } = serverContext();
      const projectId = ctx.projectId;
      const result = startProductionRun(
        db,
        {
          projectId,
          actor: "agent",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          projectId,
          planRef: { planId: args.planId, revision: args.planRevision },
          deliverableIds: args.deliverableIds,
          executionMode: args.executionMode,
          actor: "agent",
          requestId: args.requestId ?? `agent:${ctx.sessionId}:${Date.now()}`,
        },
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { runId: result.value.run.id, status: result.value.run.status, reused: result.reused };
    },
  });

  tools.register({
    name: "submit_action",
    description:
      "Submit a control action to a production run: pause, resume, or cancel. Requires explicit user approval for destructive actions.",
    parameters: z.object({
      runId: z.string(),
      action: z.enum(["pause", "resume", "cancel"]),
      reason: z.string().optional(),
    }),
    approval: {
      required: (args) => (args as { action?: string }).action === "cancel",
      policyVersion: "production-control-v1",
    },
    execute: async (args, ctx) => {
      const { db } = serverContext();
      const result = controlRun(
        db,
        {
          projectId: ctx.projectId,
          actor: "agent",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          runId: args.runId,
          action: args.action,
          reason: args.reason,
          actor: "agent",
        },
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { runId: result.value.run.id, status: result.value.run.status };
    },
  });

  tools.register({
    name: "resolve_decision",
    description:
      "Resolve a pending production decision. The decision is answered by the authenticated user; the agent cannot fabricate an answer. Call this only after the user has explicitly stated their choice.",
    parameters: z.object({
      runId: z.string(),
      decisionId: z.string(),
      answer: DecisionAnswerSchema.omit({ answeredBy: true, answeredAtMs: true }).extend({
        // 兼容回放中已有的字段，但身份和时间始终由服务端覆盖。
        answeredBy: z.string().optional(),
        answeredAtMs: z.number().optional(),
      }),
      displayedSnapshotHash: z.string(),
    }),
    execute: async (args, ctx) => {
      const { db } = serverContext();
      const result = resolveProductionDecision(
        db,
        {
          projectId: ctx.projectId,
          actor: "user",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          runId: args.runId,
          decisionId: args.decisionId,
          answer: {
            ...args.answer,
            answeredBy: ctx.authenticatedActorId ?? "",
            answeredAtMs: Date.now(),
          },
          displayedSnapshotHash: args.displayedSnapshotHash,
        },
        ctx.authenticatedActorId,
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { decisionId: result.value.decision.decisionId, status: result.value.decision.status };
    },
  });
}

/**
 * 造一个绑定到项目的 `AgentSession`：冻结提示词、装配工具与技能、解析模型、接上审计与准入。
 *
 * LLM 调用：`llm` 用 `buildRecordingLlmClient` 包了记账与审计，`agent_chat` 是来源标签；
 * provider/model 由 `resolveTextLlm` 解析——全局默认文本模型绑定 → 首个启用的 provider，
 * 凭证按个人连接 → 系统连接回退；模型选择保持全局，不得再引入项目级层（见
 * `docs/fixlog/20260622-模型解析折叠为单一全局默认.md`）。`resolveModel` 每个用户回合重解析，
 * 设置页一改就生效。回合输出是自由文本加工具调用，没有 response schema，结构化产物只由
 * 工具参数的 zod schema 约束；单次输出上限、墙钟超时与总调用预算是 `llmExecution.ts` 里
 * `DEFAULT_LLM_POLICIES` 按 purpose 给的（聊天回合 `agent_turn`，技能内 `isolated_skill`），
 * 这里只设轮数下限与空闲超时；取消信号由调用方传入（前台 SSE 的 `turn.signal`、后台任务
 * worker 的 `signal`）。
 *
 * `persisted` 有消息时才恢复历史；系统提示词文本不一致时走 `restoreReplacingSystemPrompt`，
 * 让提示词升级后同一个会话还能续用，而不是把历史整体作废。
 * `writeGuard` 是后台技能的写状态闸门（见 `runBackgroundAgentSkill`），并会关掉聊天正文的
 * 捕获路径。`maxToolRoundsFloor` 抬高轮数下限，生效值为 `max(全局设置, 下限)`。
 *
 * 回合护栏都在会话内部：连续两轮的（工具名、参数、结果）指纹完全相同算打转——硬性完成契约
 * 没满足就注入催促并暂停原轮重试（2026-10-10 产品决策，不再抛 `stalled`），否则跳出循环补一次无工具收尾；轮数或调用次数到顶时同理，
 * 有未完成的必写工具才硬失败。调用次数预算不会低于 `maxToolRounds + 2`（给收尾留余量），
 * 而输出 token 预算与墙钟超时仍是固定的真实成本上限，不随轮数放大；
 * 见 docs/fixlog/20260622-agent空转死循环与预算硬失败.md。
 */
function createProjectAgentSession(
  projectId: string,
  resolvedSessionId: string,
  persisted?: AgentSessionRow,
  writeGuard?: (kind: string, data: Record<string, unknown>, action?: string) => string | null,
  maxToolRoundsFloor?: number,
  stateOverride?: Pick<ProjectStateAccess, "read" | "write">,
  skillStreamHandlers?: LlmStreamHandlers,
): { session: AgentSession; idle: IdleManager } {
  // 全局编排设置在这里读一次；模型按项目所有者解析凭证层级，选择本身是全局的。
  // 提示词刻意不含这些值，前缀缓存才能稳定命中。
  const agentSettings = readAgentSettings();
  const { db } = serverContext();
  const projectRow = db
    .select({
      projectType: projects.projectType,
      genre: projects.genre,
      artStyle: projects.artStyle,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const model = defaultTextModelName(db, projectId);

  // 场景（`projects.projectType`，管理员可配）决定 Agent 的角色提示词与技能集。默认的
  // comic_drama 场景 rolePrompt 为 null、技能过滤器为空，`scopedSkillSource` 原样返回
  // 技能源，冻结提示词（以及前缀缓存）逐字节不变。
  const scenario = resolveProjectScenario(db, projectRow?.projectType);
  const skills = scopedSkillSource(skillSource(), scenario.skills);
  const tools = buildAgentToolRegistry(skills);

  registerProductionAgentTools(tools);

  // 自动生产模式在会话创建时读一次：开启后系统提示词追加「全流程自动执行、不逐步征求确认」段，
  // 且 `request_user_feedback` 不再把回合停成等待输入（见 packages/agent session 与设计文档
  // docs/designs/2026-11-26-自动生产与零人工确认.md）。提示词与模式一起冻结，保证持久化比较一致。
  const automationMode = automationActive(db);

  // 提示词在这里冻结——项目标题、风格、模型选择都刻意不进提示词（前缀缓存要稳定）。
  const prompt = new FrozenPrompt({
    rolePrompt: scenario.rolePrompt ?? DEFAULT_ROLE_PROMPT,
    basePrompt: DEFAULT_BASE_PROMPT,
    skillsIndex: skills.index(),
    automationMode,
  });
  const baseState = auditedStateAccess(auditOwner, { ...stateAccess(projectId), ...stateOverride });
  const guardedState: ProjectStateAccess = writeGuard
    ? {
        ...baseState,
        write: async (kind, data, action, options) => {
          const error = writeGuard(kind, data, action);
          if (error) return { error };
          return baseState.write(kind, data, action, options);
        },
        // 后台生成只能经自己的受守卫工具落库，不得再通过旧的标签捕获路径存第二份。
        captureStructured: undefined,
      }
    : baseState;
  const session = new AgentSession({
    sessionId: resolvedSessionId,
    projectId,
    prompt,
    // 自动生产模式下 `request_user_feedback` 不停回合，改为按推荐默认继续（宿主策略开关）。
    automationMode,
    llm: buildRecordingLlmClient(db, projectId, "agent_chat"),
    tools,
    skills,
    // 走审计：Agent 每次系统状态读写都落在当前回合的 trace 上（由 ambient 的
    // AsyncLocalStorage trace 归因）。
    state: guardedState,
    skillStreamHandlers,
    model,
    resolveModel: () => defaultTextModelName(serverContext().db, projectId),
    // 子 Agent 可以单独指定模型；压缩阈值与压缩后保留的条数都来自全局设置，直接透传。
    subagentModel: agentSettings.subagentModel ?? undefined,
    compressionThreshold: agentSettings.compressionThreshold,
    keepRecent: agentSettings.keepRecent,
    maxToolRounds: Math.max(agentSettings.maxToolRounds, maxToolRoundsFloor ?? 0),
    // 部分远端 provider 在流式推理块之间会停顿。请求的硬上限（`llmTimeoutMs`，默认
    // 30 min）保持不动，只把「多久没新输出算卡住」放宽到这个应用能接受的值。
    llmIdleTimeoutMs: 120_000,
    // 预发送守卫：按项目类型/题材/风格派生的规则，发现本次调用该走技能或该写库却没带上时，
    // 改写这次 LLM 调用或直接阻断（规则与降级语义见 flowGuardConfig.ts；它是深防不是 owner）。
    flowGuard: createProjectFlowGuard(db, {
      projectType: projectRow?.projectType,
      genre: projectRow?.genre,
      artStyle: projectRow?.artStyle,
    }),
    approval: createApprovalContext(db),
    // 场景工作流模型交给会话做按场景路由：comic_drama 的 stageGraph/capabilityBindings
    // 为空，会话退回内建路由逻辑，行为与之前一致。
    scenarioModel: {
      objectGraph: scenario.objectGraph,
      stageGraph: scenario.stageGraph,
      capabilityBindings: scenario.capabilityBindings,
      reviewGates: scenario.reviewGates,
    },
    // 压缩分块写成 markdown 存到项目 data root 的 chunks 目录，返回 data-root 相对引用；
    // 引用记进 `agentSessions.chunks`，事后用 `agent_archive_read` 按（会话, 分块序号）回查原文。
    archiveChunk: async (markdown) => writeAgentArchiveChunk(projectId, markdown),
  });
  if (persisted?.messages?.[0]) {
    const messages = persisted.messages as Parameters<typeof session.restore>[0];
    if (persisted.systemPrompt === prompt.text) {
      session.restore(messages, persisted.chunks);
    } else {
      session.restoreReplacingSystemPrompt(messages, persisted.chunks);
    }
  }

  const idle = new IdleManager(session, agentSettings.idleAfterMs);
  return { session, idle };
}

/**
 * 用户批准后，在活动会话里执行被挂起的那个工具调用。
 *
 * 只认凭据里的 sessionId 对应的会话，并按会话里记录的审批请求核对 projectId、sessionId、
 * toolCallId、toolName 与 turnId 全部一致；对不上就返回稳定错误码（`approval_request_missing`、
 * `approval_turn_mismatch`、`approval_tool_call_missing` 等），不抛错。
 * 副作用：把工具消息的内容替换成真实结果并发出 `tool_result`，所以同一 toolCallId 不能重复批准。
 * 本函数不自己续跑回合，调用方还要以 `resumeAfterApproval` 继续。
 */
export async function executeApprovedAgentTool(input: {
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  credential: import("@muvka/agent").ToolApprovalCredential;
  authenticatedActorId?: string;
}): Promise<unknown> {
  const { session } = getAgentSession(input.projectId, input.sessionId);
  return session.executeApprovedTool(
    input.toolCallId,
    input.turnId,
    input.credential,
    input.authenticatedActorId,
  );
}

/**
 * 把审批决定写进用户可见 transcript：追加一条 `approval` 事件，默认顺带把回合标成完成。
 * `options.finish === false` 时只记决定、不改回合状态（留给还要继续跑的路径）。
 * 只动 transcript，不碰 provider 面向的历史，也不执行工具本身。
 */
export function recordAgentApprovalDecision(
  projectId: string,
  credential: import("@muvka/agent").ToolApprovalCredential,
  options: {
    finish?: boolean;
    finishState?: Exclude<AgentTranscriptTurnState, "running" | "waiting_input">;
    finishError?: string;
  } = {},
): void {
  const snapshot = loadAgentTranscript(projectId, credential.sessionId);
  const withDecision = projectAgentTranscriptEvent(snapshot, {
    type: "approval",
    approval: {
      requestId: credential.requestId,
      status: credential.status,
      projectId: credential.projectId,
      sessionId: credential.sessionId,
      turnId: credential.turnId,
      toolCallId: credential.toolCallId,
      toolName: credential.toolName,
      expiresAt: credential.expiresAt,
      reason: credential.status === "approved" ? "approved_and_consumed" : "denied_by_user",
    },
  });
  saveAgentTranscript(
    projectId,
    credential.sessionId,
    options.finish === false
      ? withDecision
      : finishAgentTranscriptTurn(withDecision, {
          state: options.finishState ?? "completed",
          finishedAt: now(),
          ...(options.finishError ? { error: options.finishError } : {}),
        }),
  );
}

/**
 * 让后台任务用一条独立会话跑一个斜杠技能，返回最终的助手文本。
 *
 * 会话 id 是 `background-<taskId>`：直接新建、不进 `sessions` 缓存，也不落 `agentSessions`
 * 行，任务结束即弃（历史随会话对象一起回收）。
 * `signal` 由任务 worker 传入，取消任务时中断本轮；`writeGuard` 拦下被禁的状态写入；
 * 这条路不捕获聊天正文里的标签产物——后台生成只能经守卫工具落库。
 * `promo-clip-plan` 技能额外抬高轮数下限（见 `BACKGROUND_PROMO_CLIP_MAX_TOOL_ROUNDS`）。
 * 回合上下文（stage/activeTab/剧集）由 `buildProjectAgentTurnContext` 组装后交给技能。
 */
export async function runBackgroundAgentSkill(input: {
  projectId: string;
  taskId: string;
  skill: string;
  task: string;
  signal: AbortSignal;
  episodeId?: string;
  workflowTarget?: { kind: string; id?: string };
  writeGuard: (kind: string, data: Record<string, unknown>, action?: string) => string | null;
  stateOverride?: Pick<ProjectStateAccess, "read" | "write">;
  generationStage?: { key: string };
  storyboardRepair?: {
    episodeId: string;
    sourceFingerprint: string;
    onCommitted: (kind: "storyboards" | "workspace") => void;
  };
  skillStreamHandlers?: LlmStreamHandlers;
}): Promise<string> {
  const { db } = serverContext();
  const maxToolRoundsFloor =
    input.skill === "promo-clip-plan" ? BACKGROUND_PROMO_CLIP_MAX_TOOL_ROUNDS : undefined;
  const { session } = createProjectAgentSession(
    input.projectId,
    `background-${input.taskId}${input.generationStage ? `-${input.generationStage.key}` : ""}`,
    undefined,
    input.writeGuard,
    maxToolRoundsFloor,
    input.storyboardRepair
      ? createStoryboardRepairState(
          db,
          input.projectId,
          input.storyboardRepair.episodeId,
          input.storyboardRepair.sourceFingerprint,
          stateAccess(input.projectId),
          input.storyboardRepair.onCommitted,
        )
      : input.stateOverride,
    input.skillStreamHandlers,
  );
  return session.send(`/${input.skill} ${input.task}`, {
    signal: input.signal,
    hostRoutedSkill: true,
    ...(input.storyboardRepair ? { hostWorkflowText: "生成并保存分镜表。" } : {}),
    ...(input.generationStage
      ? { hostWorkflowText: "生成并保存故事骨架。", surface: "script" as const }
      : {}),
    context: buildProjectAgentTurnContext(db, input.projectId, {
      stage: input.episodeId ? "production" : "script",
      activeTab: input.skill,
      ...(input.episodeId ? { scriptEpisodeId: input.episodeId } : {}),
    }),
    ...(input.episodeId
      ? { surface: input.workflowTarget ? ("production" as const) : ("script" as const) }
      : {}),
    ...(input.workflowTarget ? { target: input.workflowTarget } : {}),
    ...(input.episodeId ? { scriptEpisodeId: input.episodeId } : {}),
  });
}

/**
 * 把活会话的 provider 面向历史（`session.serialize()`）落库，顺带刷新标题；
 * `options.makeActive` 为真时同时把该会话设为项目的当前会话。
 * 会话不在进程内缓存里就直接返回——没有活会话就没有新历史可存。
 * 会话属于别的项目时抛 `AgentSessionNotFoundError`。
 */
export function saveAgentSession(
  projectId: string,
  sessionId: string,
  options: { makeActive?: boolean; firstUserText?: string; conversationSummary?: string } = {},
): void {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  const { session } = entry;
  if (session.projectId !== projectId) throw new AgentSessionNotFoundError();
  persistAgentSession(projectId, { ...session.serialize(), sessionId: session.sessionId }, options);
}

/**
 * 读用户可见 transcript 快照；库里没有就返回空快照。
 *
 * 数据库是这些消息的事实来源，实时层只是尽力而为：SSE 事件由路由缓冲（`agentTurnRegistry.record`），
 * 断线重连时回放，而长期记录以这里读出的 transcript 为准。
 * 只在库里一条消息都没有、且传入了 `legacyMessages`（路由传 `session.visibleHistory()`）时，
 * 才用它们种一份 transcript 并立刻落库；这条路径兼容没有 transcript 数据的旧会话，
 * 此后两个持久域各自演进。
 */
export function loadAgentTranscript(
  projectId: string,
  sessionId: string,
  legacyMessages: AgentTranscriptMessage[] = [],
): AgentTranscriptSnapshot {
  const db = serverContext().db;
  const row = db
    .select({ transcript: agentSessions.transcript })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .get();
  let snapshot = normalizeAgentTranscript(row?.transcript);
  if (snapshot.messages.length === 0 && legacyMessages.length > 0) {
    snapshot = normalizeAgentTranscript({
      version: 1,
      messages: legacyMessages,
      pendingUserQuestion: null,
      turn: null,
      revision: 1,
    });
    saveAgentTranscript(projectId, sessionId, snapshot);
  }
  return snapshot;
}

/**
 * 写用户可见 transcript（单独一列，不动模型历史）。按 `projectId` + `sessionId` 定位，
 * 项目对不上时更新 0 行；写入前会先归一化形状。
 */
export function saveAgentTranscript(
  projectId: string,
  sessionId: string,
  snapshot: AgentTranscriptSnapshot | ReturnType<typeof persistedAgentTranscript>,
): void {
  saveAgentTranscriptRow(projectId, sessionId, snapshot);
}

/**
 * 回收会话的进程内运行时：停空闲计时器并把它移出进程缓存；不碰库。
 *
 * 调用方必须先完成持久化删除（`agentConversations.ts:deleteAgentConversation`）再调用本函数，
 * 否则运行中的轮次可能在回收后把已删会话重新写活。已删除的会话不能再在空闲阈值后发起真实的
 * LLM 压缩 / 预热调用，所以摘缓存前先停 `idle`。缓存里同 id 但属于别的项目的会话不动。
 */
export function evictAgentSessionRuntime(projectId: string, sessionId: string): void {
  const cached = sessions.get(sessionId);
  if (cached?.session.projectId !== projectId) return;
  cached.idle.stop();
  sessions.delete(sessionId);
}

/**
 * 取会话行：给了 sessionId 就按 id 查（必须属于本项目且未删除）；没给就找当前会话指针，
 * 指针没指向可用会话时返回 `undefined`——只读，不建行。
 */
function resolveAgentSessionRow(
  projectId: string,
  sessionId?: string | null,
): AgentSessionRow | undefined {
  const db = serverContext().db;
  if (sessionId) {
    return db
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.projectId, projectId),
          eq(agentSessions.id, sessionId),
          eq(agentSessions.deletedAt, 0),
        ),
      )
      .get();
  }
  const activeId = getActiveAgentSessionId(projectId);
  if (!activeId) return undefined;
  return db
    .select()
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, activeId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
}
