/**
 * 项目数据地图：每张 schema 表恰好分类一次，并为纳入项目包的表声明列角色（D-1108）。
 *
 * 用途：项目打包 / 导入 / 克隆与彻底删除共用的唯一事实来源——哪些表属于项目、哪些列是 ID、媒体引用、
 * 在途状态、计费引用。`projectDeletion.ts:collectProjectMediaRefs` 从这里派生要收集的媒体列，
 * 新增含媒体路径的列只需在这里声明，删除与归档两侧同时生效。
 * 不变量：纯数据与小工具，不碰数据库、不读文件；表名与列名都用 `@muvka/db` 导出的 TypeScript 标识符
 * （camelCase），与 drizzle 行对象的属性一致；`registry.test.ts` 逐表核对分类唯一、ID / 路径 / 状态类列
 * 已声明、外键不指向包外未声明的表。
 * 未声明的字符串列与 JSON 列一律按「文本」处理：导入时深度做 ID 词元与媒体引用重写。
 * 边界：`session_copy` 三张表不声明列角色，由会话复制契约在事务内写入；`projects` 写进导入项目壳，
 * 不走通用行插入。设计来源：docs/designs/2026-11-05-画布与项目归档.md（D-1108）。
 */

/** 媒体种类。 */
export type MediaRefKind = "image" | "video" | "audio";

/** 媒体引用列的种类描述：固定一种，或按同行另一列的取值决定。 */
export type MediaRefKindSpec =
  | MediaRefKind
  | {
      /** 决定种类的同行列（TypeScript 属性名）。 */
      byColumn: string;
      /** 列值 → 种类；未命中时按 `fallback` 处理。 */
      map: Readonly<Record<string, MediaRefKind>>;
      /** `infer_path` 按文件扩展名推断、推不出按图片；`skip` 不收集；或固定一种。 */
      fallback: MediaRefKind | "infer_path" | "skip";
    };

/** 一个媒体引用列：值是 data ref / 本地路径 / 远端 URL，或它们的 JSON 数组（`list`）。 */
export interface MediaRefSpec {
  kind: MediaRefKindSpec;
  /** 列是字符串数组。 */
  list?: boolean;
  /** 只在同行另一列取值属于 `in` 时才算引用（例如只有蒙版与标记来源是独立字节）。 */
  onlyWhen?: { column: string; in: readonly string[] };
}

/** 列角色。 */
export type ColumnRole =
  | "pk"
  | "project"
  | "owner_user"
  /** 包内 ID：按映射重写；`poly` 是多态引用（目标表由同行另一列决定）。 */
  | { ref: string }
  /** 可能指向全局行：映射内重写，目标库存在则保留，否则置空并报告。 */
  | { refGlobal: string }
  /** 指向不进包的行（如任务）：置空。 */
  | "ref_excluded"
  | { mediaRef: MediaRefSpec }
  /** 媒体版本外键：由清单的媒体条目在目标端重新登记。 */
  | "media_version"
  /** 在途状态归一：值落在 `inflight` 时改写为 `to`。 */
  | { runState: { inflight: readonly string[]; to: string } }
  /** 计费引用：置空。 */
  | "billing_ref"
  /** 置列默认值。 */
  | "reset"
  /** 原样复制（哈希、枚举、数值、逻辑键）。 */
  | "plain";

/** 一张表的分类。 */
export type TablePolicy =
  | { mode: "include"; scope: "project_id"; columns: Readonly<Record<string, ColumnRole>> }
  | { mode: "session_copy"; reason: string }
  | { mode: "exclude"; reason: string }
  | { mode: "global"; reason: string };

function include(columns: Record<string, ColumnRole>): TablePolicy {
  return { mode: "include", scope: "project_id", columns };
}
function sessionCopy(reason: string): TablePolicy {
  return { mode: "session_copy", reason };
}
function exclude(reason: string): TablePolicy {
  return { mode: "exclude", reason };
}
function global(reason: string): TablePolicy {
  return { mode: "global", reason };
}

/**
 * 候选行（视频 / 媒体）的在途状态：排队与生成中，加上视频远端回收的 `remote_pending` / `abandoned_pending`。
 * 导入时它们没有可继续的任务或远端凭据，统一落 `failed`（伴随改写见 `remap.ts`）。
 */
const CANDIDATE_INFLIGHT_STATES = [
  "queued",
  "generating",
  "remote_pending",
  "abandoned_pending",
] as const;

/** 全部 schema 表的分类；include 表的声明顺序决定媒体引用的收集顺序。 */
export const PROJECT_DATA_MAP: Readonly<Record<string, TablePolicy>> = {
  projects: include({
    id: "pk",
    userId: "owner_user",
    directorStyleId: { refGlobal: "directorStyles" },
    narratorVoiceProfileId: { ref: "voiceProfiles" },
    deletedAt: "reset",
    purgeMediaKinds: "reset",
    importState: "plain",
  }),
  novels: include({
    id: "pk",
    projectId: "project",
    sourcePath: "reset",
    styleId: { refGlobal: "directorStyles" },
    status: "plain",
  }),
  storyBible: include({
    id: "pk",
    projectId: "project",
    novelId: { ref: "novels" },
    state: "plain",
  }),
  novelMemory: include({
    id: "pk",
    projectId: "project",
    novelId: { ref: "novels" },
  }),
  chapters: include({
    id: "pk",
    novelId: { ref: "novels" },
    projectId: "project",
    writeState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    eventState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
  }),
  chapterEvents: include({
    id: "pk",
    projectId: "project",
    chapterId: { ref: "chapters" },
    confirmState: "plain",
  }),
  scriptWorkspaces: include({
    id: "pk",
    projectId: "project",
  }),
  scriptEpisodes: include({
    id: "pk",
    projectId: "project",
    extractState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
  }),
  episodeCharacterBindings: include({
    id: "pk",
    projectId: "project",
    scriptEpisodeId: { ref: "scriptEpisodes" },
    characterAssetId: { ref: "assets" },
    boundAssetId: { ref: "poly" },
  }),
  episodeProductionWorkspaces: include({
    id: "pk",
    projectId: "project",
    scriptEpisodeId: { ref: "scriptEpisodes" },
  }),
  characterBios: include({
    id: "pk",
    projectId: "project",
  }),
  worldbuilding: include({
    id: "pk",
    projectId: "project",
  }),
  episodeOutlines: include({
    id: "pk",
    projectId: "project",
    coveredEventIds: { ref: "chapterEvents" },
  }),
  productionWorkspaces: include({
    id: "pk",
    projectId: "project",
  }),
  assets: include({
    id: "pk",
    projectId: "project",
    promptStatus: "plain",
    referenceImagePath: { mediaRef: { kind: "image" } },
    generatedImagePath: { mediaRef: { kind: "image" } },
    generationState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    relatedScriptIds: { ref: "poly" },
    relatedStoryboardIds: { ref: "poly" },
    voiceProfileId: { ref: "voiceProfiles" },
    voiceBindState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    filePath: {
      mediaRef: {
        kind: { byColumn: "type", map: { clip: "video", audio: "audio" }, fallback: "infer_path" },
      },
    },
    sheetConfirmedImagePath: { mediaRef: { kind: "image" } },
  }),
  derivedAssets: include({
    id: "pk",
    projectId: "project",
    baseAssetId: { ref: "assets" },
    promptStatus: "plain",
    referenceImagePath: { mediaRef: { kind: "image" } },
    generatedImagePath: { mediaRef: { kind: "image" } },
    generationState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
  }),
  scriptEpisodeAssets: include({
    id: "pk",
    projectId: "project",
    scriptEpisodeId: { ref: "scriptEpisodes" },
    assetId: { ref: "poly" },
  }),
  imageFlows: include({
    id: "pk",
    projectId: "project",
    referenceImagePaths: { mediaRef: { kind: "image", list: true } },
    resultImagePath: { mediaRef: { kind: "image" } },
    state: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    targetId: { ref: "poly" },
  }),
  storyboards: include({
    id: "pk",
    projectId: "project",
    scriptEpisodeId: { ref: "scriptEpisodes" },
    trackId: { ref: "videoTracks" },
    promptStatus: "plain",
    relatedAssetIds: { ref: "poly" },
    imagePath: { mediaRef: { kind: "image" } },
    generationState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    audioPath: { mediaRef: { kind: "audio" } },
    audioState: { runState: { inflight: ["queued", "generating"], to: "idle" } },
  }),
  storyboardAssets: include({
    id: "pk",
    projectId: "project",
    storyboardId: { ref: "storyboards" },
    assetId: { ref: "poly" },
  }),
  videoTracks: include({
    id: "pk",
    projectId: "project",
    scriptEpisodeId: { ref: "scriptEpisodes" },
    storyboardId: { ref: "storyboards" },
    referenceAssetIds: { ref: "poly" },
    storyboardImagePath: { mediaRef: { kind: "image" } },
    lastFrameImagePath: { mediaRef: { kind: "image" } },
    selectedCandidateId: { ref: "videoCandidates" },
    remoteJobId: "reset",
    generationSnapshotRef: "plain",
    state: { runState: { inflight: ["queued", "generating"], to: "idle" } },
    audioAssetIds: { ref: "poly" },
  }),
  videoTrackStoryboards: include({
    id: "pk",
    projectId: "project",
    videoTrackId: { ref: "videoTracks" },
    storyboardId: { ref: "storyboards" },
  }),
  videoTrackReferences: include({
    id: "pk",
    projectId: "project",
    videoTrackId: { ref: "videoTracks" },
    sourceId: { ref: "poly" },
  }),
  videoCandidates: include({
    id: "pk",
    trackId: { ref: "videoTracks" },
    projectId: "project",
    filePath: { mediaRef: { kind: "video" } },
    taskId: "ref_excluded",
    remoteProviderId: "reset",
    remoteJobId: "reset",
    remoteState: "reset",
    recoveryState: "plain",
    generationSnapshotRef: "plain",
    state: { runState: { inflight: CANDIDATE_INFLIGHT_STATES, to: "failed" } },
    sourceCandidateId: { ref: "poly" },
    sourceTrackId: { ref: "videoTracks" },
    billingReference: "billing_ref",
  }),
  mediaCandidates: include({
    id: "pk",
    projectId: "project",
    scopeId: { refGlobal: "creationScopes" },
    targetId: { ref: "poly" },
    filePath: {
      mediaRef: {
        kind: {
          byColumn: "mediaKind",
          map: { image: "image", video: "video", audio: "audio" },
          fallback: "skip",
        },
      },
    },
    state: { runState: { inflight: CANDIDATE_INFLIGHT_STATES, to: "failed" } },
    generationSnapshotRef: "plain",
  }),
  mediaCandidateSources: include({
    candidateId: { ref: "mediaCandidates" },
    projectId: "project",
    sourceCandidateId: { ref: "poly" },
    sourceRef: {
      mediaRef: { kind: "image", onlyWhen: { column: "role", in: ["mask", "markup"] } },
    },
  }),
  referenceBreakdowns: include({
    id: "pk",
    projectId: "project",
    sourceMediaVersionId: "media_version",
    state: { runState: { inflight: ["queued", "running"], to: "cancelled" } },
    visionState: "plain",
    visionModelRef: "plain",
    taskId: "ref_excluded",
  }),
  referenceBreakdownShots: include({
    id: "pk",
    breakdownId: { ref: "referenceBreakdowns" },
    projectId: "project",
    keyframeRef: { mediaRef: { kind: "image" } },
    visionState: "plain",
  }),
  storyboardReferenceSuggestions: include({
    id: "pk",
    projectId: "project",
    storyboardId: { ref: "storyboards" },
    breakdownId: { ref: "referenceBreakdowns" },
    shotId: { ref: "referenceBreakdownShots" },
    state: "plain",
  }),
  deliveryGateRuns: include({
    id: "pk",
    projectId: "project",
    candidateId: { ref: "poly" },
    status: { runState: { inflight: ["pending"], to: "stale" } },
  }),
  deliveryGateResults: include({
    id: "pk",
    projectId: "project",
    gateRunId: { ref: "deliveryGateRuns" },
    checkId: "plain",
    status: "plain",
  }),
  deliveryTimelines: include({
    id: "pk",
    projectId: "project",
    status: { runState: { inflight: ["queued", "running"], to: "cancelled" } },
    taskId: "ref_excluded",
    outputCandidateId: { ref: "mediaCandidates" },
  }),
  deliveryTimelineItems: include({
    id: "pk",
    projectId: "project",
    timelineId: { ref: "deliveryTimelines" },
    scriptEpisodeId: { ref: "scriptEpisodes" },
    videoTrackId: { ref: "videoTracks" },
    selectedCompositeId: { ref: "mediaCandidates" },
    gateRunIds: { ref: "deliveryGateRuns" },
  }),
  deliveryCompilations: include({
    id: "pk",
    projectId: "project",
    status: { runState: { inflight: ["queued", "running"], to: "cancelled" } },
    taskId: "ref_excluded",
    outputCandidateId: { ref: "mediaCandidates" },
  }),
  deliveryCompilationMembers: include({
    id: "pk",
    projectId: "project",
    compilationId: { ref: "deliveryCompilations" },
    scriptEpisodeId: { ref: "scriptEpisodes" },
    timelineId: { ref: "deliveryTimelines" },
    outputCandidateId: { ref: "mediaCandidates" },
    outputGateRunId: { ref: "deliveryGateRuns" },
  }),
  deliveryVariantGroups: include({
    id: "pk",
    projectId: "project",
    targetId: { ref: "poly" },
    baselineMemberId: { ref: "deliveryVariantMembers" },
    winnerMemberId: { ref: "deliveryVariantMembers" },
    status: "plain",
  }),
  deliveryVariantMembers: include({
    id: "pk",
    projectId: "project",
    groupId: { ref: "deliveryVariantGroups" },
    candidateId: { ref: "poly" },
    baselineMemberId: { ref: "deliveryVariantMembers" },
    sourceMemberId: { ref: "deliveryVariantMembers" },
    supersedesMemberId: { ref: "deliveryVariantMembers" },
    batchId: "ref_excluded",
    clipId: { ref: "poly" },
    taskId: "ref_excluded",
    gateRunId: { ref: "deliveryGateRuns" },
    status: "plain",
  }),
  directorStyles: include({
    id: "pk",
    projectId: "project",
  }),
  creativeMemory: include({
    id: "pk",
    projectId: "project",
    sourceSessionId: { ref: "poly" },
    sourceTurnId: "plain",
  }),
  versionSnapshots: include({
    id: "pk",
    projectId: "project",
    objectId: { ref: "poly" },
  }),
  episodeRevisionHeads: include({
    id: "pk",
    projectId: "project",
    episodeId: { ref: "scriptEpisodes" },
  }),
  reviewAnnotations: include({
    id: "pk",
    projectId: "project",
    targetId: { ref: "poly" },
    status: "plain",
  }),
  workflowDefinitions: include({
    id: "pk",
    projectId: "project",
    state: "plain",
  }),
  operationNodeRevisions: include({
    id: "pk",
    operationId: "plain",
    workflowId: { ref: "workflowDefinitions" },
    projectId: "project",
    state: "plain",
    promptRevisionId: "plain",
  }),
  operationEdges: include({
    id: "pk",
    workflowId: { ref: "workflowDefinitions" },
    projectId: "project",
    sourceNodeId: "plain",
    sourcePortId: "plain",
    targetNodeId: "plain",
    targetPortId: "plain",
  }),
  voiceProfiles: include({
    id: "pk",
    projectId: "project",
    state: "plain",
    anchorMediaVersionId: "media_version",
    sourceVoiceId: "plain",
  }),
  soundLibraryEntries: include({
    id: "pk",
    projectId: "project",
    mediaVersionId: "media_version",
    recipeId: "plain",
    qaState: "plain",
    state: "plain",
  }),
  projectSoundChoices: include({
    id: "pk",
    projectId: "project",
    entryId: { ref: "soundLibraryEntries" },
  }),
  agentSessions: sessionCopy(
    "会话行、钉与决策候选写进切片库供会话复制读取；由会话复制契约在事务内写入，不进通用行插入",
  ),
  agentContextPins: sessionCopy(
    "会话行、钉与决策候选写进切片库供会话复制读取；由会话复制契约在事务内写入，不进通用行插入",
  ),
  agentDecisionCandidates: sessionCopy(
    "会话行、钉与决策候选写进切片库供会话复制读取；由会话复制契约在事务内写入，不进通用行插入",
  ),
  tasks: exclude("运行期队列；复制会造成重跑或悬挂，候选上的 taskId 置空"),
  usageRecords: exclude("用量记录属账本邻域，不复制"),
  productionBudgetEvents: exclude("预算事件属账本邻域，不复制"),
  approvalEvents: exclude("签名审批凭证绑定源项目 / 会话 / 轮次且只追加，克隆与导入都不继承授权"),
  productionRuns: exclude("执行历史，绑定任务与运行期，业务结果已在业务行里"),
  productionOperations: exclude("执行历史，绑定任务与运行期，业务结果已在业务行里"),
  productionEvents: exclude("执行历史，绑定任务与运行期，业务结果已在业务行里"),
  operationCommandReceipts: exclude("幂等回执，绑定请求与运行期"),
  promoBatchRuns: exclude("批量宣传片运行记录，绑定运行期状态"),
  modelBindings: exclude("provider 相关绑定，换机后无意义且可能指向不存在的连接"),
  agentQueuedInputs: exclude("待发送的排队输入是运行期瞬态，复制会在副本里重放用户输入"),
  users: global("账号"),
  authSessions: global("登录会话"),
  settings: global("全局设置"),
  personalProviderDefinitions: global("账号级 provider 定义"),
  providerConfigs: global("provider 连接与密钥相关"),
  providerFileReferences: global("provider 侧文件引用"),
  providerSkillReferences: global("provider 侧技能引用"),
  providerTrials: global("账号级试用记录"),
  genreStrategies: global("全局类型策略"),
  skillRegistry: global("全局技能登记"),
  scenarioConfigs: global("全局场景配置"),
  comfyApiFiles: global("全局 ComfyUI 工作流文件"),
  skillRoutes: global("全局技能路由"),
  mediaAssetVersions: global("不按行复制：版本由清单的媒体条目在目标端重新登记（去重）"),
  mediaAssetMemberships: global("不按行复制：项目作用域成员关系在目标端重建"),
  creationScopes: global("不按行复制：目标端重建作用域"),
  creationThreads: global("创作首页生成血缘与会话，第一版不进包"),
  generationRequests: global("创作首页生成血缘，第一版不进包"),
  generationRequestInputs: global("创作首页生成血缘，第一版不进包"),
  generationAttempts: global("创作首页生成血缘，第一版不进包"),
  generationRequestOutputs: global("创作首页生成血缘，第一版不进包"),
  generationEvents: global("创作首页生成血缘，第一版不进包"),
};

/** 一个待收集的媒体引用列。 */
export interface MediaRefColumn {
  /** `@muvka/db` 导出的表标识符。 */
  table: string;
  /** 行对象上的属性名。 */
  column: string;
  spec: MediaRefSpec;
}

/** 按数据地图顺序列出全部媒体引用列；彻底删除与归档共用。 */
export function projectMediaRefColumns(): MediaRefColumn[] {
  const out: MediaRefColumn[] = [];
  for (const [table, policy] of Object.entries(PROJECT_DATA_MAP)) {
    if (policy.mode !== "include") continue;
    for (const [column, role] of Object.entries(policy.columns)) {
      if (typeof role === "object" && "mediaRef" in role) {
        out.push({ table, column, spec: role.mediaRef });
      }
    }
  }
  return out;
}
