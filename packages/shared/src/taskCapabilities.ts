/**
 * 任务能力目录：每个 `TaskType` 的模型模态、所属阶段、可用性、可创建入口与遗留状态。
 *
 * 数据通道：这里是「谁能创建任务」的唯一声明处。页面路由、Agent 工具、标准提示词服务和 worker 内部链
 * 在入队前都调用 `assertTaskCreatable()`；Agent 路由还用阶段与任务类型做前置过滤。
 *
 * 不变量：
 *   1. 每个 `TaskType` 恰好一条能力声明（对象以 `Record<TaskType, TaskCapability>` 约束），新增任务类型必须同步这里；
 *   2. `creatableEntrypoints` 非空的任务类型必须有真实注册的 worker，否则行会永远停在 `pending`
 *      （`apps/web/src/lib/server/workerCoverage.test.ts` 按 workers 源码断言这一点）；
 *   3. `replacement` 记录替代入口名，只有 `legacy` 类型被拒时会随错误返回；
 *      `disabledReason` 是 `disabled` 类型的必填说明。
 *
 * 边界：本模块不注册 worker、不写库、不校验项目权限；它只回答「这个类型在当前构建里能不能建、从哪个入口建」。
 */
import { type ModelKind, type TaskType, TaskType as TaskTypeSchema } from "./enums.js";

/**
 * 任务类型的可用性：
 * `public` 允许面向用户的入口（页面路由、Agent 工具）；
 * `internal` 只允许服务端内部链路（worker 内部、标准提示词服务）；
 * `legacy` 只用于排空旧任务；`disabled` 任何入口都不允许创建。
 */
export type TaskAvailability = "public" | "internal" | "legacy" | "disabled";

/**
 * 创建入口的调用面：`page_route` 页面与 API 路由、`agent_tool` Agent 工具、
 * `standard_prompt_service` 标准提示词服务、`worker_internal` worker 串起的内部链、
 * `worker_legacy_drain` 仅为排空旧任务、`none` 无入口。
 */
export type TaskEntrypoint =
  | "page_route"
  | "agent_tool"
  | "standard_prompt_service"
  | "worker_internal"
  | "worker_legacy_drain"
  | "none";

/**
 * 任务在创作流程里的归属阶段，用于任务列表分组与 Agent 路由的阶段过滤。
 * 取值与内置工作流阶段名一致，另外多一个 `prompt`（提示词任务自成一段，不在页面阶段里）。
 */
export type TaskCapabilityStage =
  | "project"
  | "novel"
  | "script"
  | "production"
  | "asset"
  | "storyboard"
  | "prompt"
  | "video"
  | "audio"
  | "delivery";

/** 一个任务类型的能力声明，回答「用什么模型、归哪个阶段、能不能建、从哪建」。 */
export interface TaskCapability {
  type: TaskType;
  /**
   * 该类型默认消费的模型模态；null 表示不直接调模型（纯编排、检查类任务）。
   * 例外是 `prompt_generation`：模态取决于目标对象，见 {@link modelKindForTask}。
   */
  modelKind: ModelKind | null;
  stage: TaskCapabilityStage;
  availability: TaskAvailability;
  /** 允许的创建入口；空数组表示任何入口都不能创建。 */
  creatableEntrypoints: readonly TaskEntrypoint[];
  /**
   * 是否允许 Agent 工具创建。声明用途，实际门禁按 `creatableEntrypoints` 判断
   * （Agent 走 `agent_tool` 入口）。
   */
  agentCreatable: boolean;
  /** 是否只用于排空旧任务：为 true 时入口只剩 `worker_legacy_drain`。 */
  legacyDrain: boolean;
  /** 替代入口或替代任务名；仅 `legacy` 类型被拒时会随错误一起返回，其他类型上的取值当前只作登记。 */
  replacement?: string;
  /** 禁用原因，直接展示给调用方；`availability: "disabled"` 时必填。 */
  disabledReason?: string;
  /**
   * 当前构建没有真实 worker：`workers.ts` 只为这些类型注册抛错占位，让孤儿行明确失败，
   * 而不是永远挂着 `pending`。因其他原因被禁用的类型（如 `image_flow_generation`）可能有真实 worker。
   */
  noWorker?: boolean;
}

/** 创建被拒的稳定错误：legacy 带替代物，disabled 带原因，wrong_entrypoint 带期望入口列表。 */
export type TaskCreationError =
  | { code: "legacy_task_type"; type: TaskType; replacement: string }
  | { code: "disabled_task_type"; type: TaskType; reason: string }
  | { code: "wrong_entrypoint"; type: TaskType; expected: readonly TaskEntrypoint[] };

/** 创建门禁的结果：通过时带能力声明，拒绝时带稳定错误码。 */
export type TaskCreationPolicy =
  | { ok: true; capability: TaskCapability }
  | { ok: false; error: TaskCreationError };

/**
 * 枚举里有、但当前构建没有 worker 的场景任务类型共用的 `disabledReason`。
 * 写成同一个常量，`workerCoverage.test.ts` 与场景注册表的 tripwire 不用硬编码类型名就能识别这批类型。
 */
export const SCENARIO_TASK_DISABLED_REASON =
  "This scenario task type has no generation worker in this build yet — run the stage from its page workflow instead.";

/**
 * 按 `TaskType` 穷尽声明的能力目录，分三段：
 * 通用任务、场景任务（无 worker，全部 disabled）、统一生产运行任务（等 coordinator 接线）。
 */
const TASK_CAPABILITIES = {
  creative_document_generation: {
    type: "creative_document_generation",
    modelKind: "text",
    stage: "script",
    availability: "internal",
    creatableEntrypoints: ["page_route", "worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  story_bible_generation: {
    type: "story_bible_generation",
    modelKind: "text",
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_outline_generation: {
    type: "chapter_outline_generation",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  chapter_writing: {
    type: "chapter_writing",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  chapter_event_extraction: {
    type: "chapter_event_extraction",
    modelKind: "text",
    stage: "novel",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  asset_extraction: {
    type: "asset_extraction",
    modelKind: "text",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  asset_feature_extraction: {
    type: "asset_feature_extraction",
    modelKind: "text",
    stage: "asset",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  prompt_generation: {
    type: "prompt_generation",
    modelKind: "text",
    stage: "prompt",
    availability: "internal",
    creatableEntrypoints: ["standard_prompt_service"],
    agentCreatable: false,
    legacyDrain: false,
    replacement: "generate_object_prompt",
  },
  asset_image_generation: {
    type: "asset_image_generation",
    modelKind: "image",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  derived_asset_generation: {
    type: "derived_asset_generation",
    modelKind: "image",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  storyboard_image_generation: {
    type: "storyboard_image_generation",
    modelKind: "image",
    stage: "storyboard",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // worker 与 `image_flows` 表都是完整的，只是没有任何路由、页面或画布动作会插入 image flow 行
  // （只有测试会）。因此入队这类任务注定以 `Image flow not found` 失败，入口保持关闭，不向 Agent
  // 宣传这个能力；worker 仍然注册，旧构建留下的行还能被排空。
  image_flow_generation: {
    type: "image_flow_generation",
    modelKind: "image",
    stage: "asset",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Image flows have no creation entrypoint in this build — generate the image from its asset, derived asset or storyboard instead.",
  },
  video_prompt_generation: {
    type: "video_prompt_generation",
    modelKind: "video",
    stage: "video",
    availability: "legacy",
    creatableEntrypoints: ["worker_legacy_drain"],
    agentCreatable: false,
    legacyDrain: true,
    replacement: "generate_object_prompt",
  },
  video_generation: {
    type: "video_generation",
    modelKind: "video",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool", "worker_internal"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // 首页会话式生成：私有创作线程与项目创作线程都走这一个任务类型，与旧的项目生成共用同一条
  // TaskCenter 队列，没有第二个派发器。provider/model 的事实由冻结的 generation request/attempt
  // 拥有，所以这个类型只能由 generations API 在服务端创建，不开放页面路由或 Agent 工具。
  creation_generation: {
    type: "creation_generation",
    modelKind: null,
    stage: "video",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 视听创作方案的节点图（`create_native_av_task`）已经端到端声明（枚举、Agent 工具、i18n），
  // 但真正的派发链——reconciler 入队、prepared invocation 快照、H3/Seedance provider 适配——
  // 仍是待办：`.markgate/backlogs/2026-09-11-原生音画节点制作重塑/epic-04-graph-scheduler.md`
  // T-E04-F01-025/026。worker 存在前所有入口保持关闭（与 `production_operation` 一样）：
  // 提前打开会让 Agent 工具建出没有 worker 会取的行，正是 `workerCoverage.test.ts` 防的静默挂起。
  native_av_generation: {
    type: "native_av_generation",
    modelKind: "video",
    stage: "video",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Native audio+video generation has no execution worker in this build yet — the graph reconciler and H3/Seedance dispatch wiring (T-E04-F01-025/026) is still pending.",
    noWorker: true,
  },
  video_lipsync: {
    type: "video_lipsync",
    modelKind: "video",
    stage: "video",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  video_composite: {
    type: "video_composite",
    modelKind: null,
    stage: "video",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  delivery_gate_check: {
    type: "delivery_gate_check",
    modelKind: null,
    stage: "delivery",
    availability: "internal",
    creatableEntrypoints: ["worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  delivery_assembly: {
    type: "delivery_assembly",
    modelKind: null,
    stage: "delivery",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  voice_binding: {
    type: "voice_binding",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  tts_generation: {
    type: "tts_generation",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route", "agent_tool"],
    agentCreatable: true,
    legacyDrain: false,
  },
  // 试听选择必须是人，所以 Agent 不能直接创建；入口是资产页的音色对话框路由。
  voice_design: {
    type: "voice_design",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  voice_clone_prepare: {
    type: "voice_clone_prepare",
    modelKind: "tts",
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 纯本地 ffmpeg 渲染，不消耗任何 provider；入口是素材库页的「安装内置音效」路由。
  sound_recipe_render: {
    type: "sound_recipe_render",
    modelKind: null,
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  export: {
    type: "export",
    modelKind: null,
    stage: "delivery",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // ── 能力升级三期（2026-11-05）：八个新类型，全部只有页面路由入口，Agent 不可创建 ──────────
  // 精修写新候选而不是目标状态，所以失败不会让已采用的图消失；派发后有本地合成步骤，可重启续跑。
  image_refinement: {
    type: "image_refinement",
    modelKind: "image",
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 纯本地确定性裁切，不调模型，所以不进任何图片 provider 池。
  image_grid_split: {
    type: "image_grid_split",
    modelKind: null,
    stage: "asset",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 视觉说明与节奏小结经带视觉能力的文本模型，所以模态是 text。
  reference_breakdown: {
    type: "reference_breakdown",
    modelKind: "text",
    stage: "storyboard",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // page_route 供「识别台词」重试，worker_internal 供拉片 worker 续建；带 page_route 必须是 public。
  speech_transcription: {
    type: "speech_transcription",
    modelKind: "transcription",
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route", "worker_internal"],
    agentCreatable: false,
    legacyDrain: false,
  },
  project_archive_import: {
    type: "project_archive_import",
    modelKind: null,
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  media_compat_preview: {
    type: "media_compat_preview",
    modelKind: null,
    stage: "production",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 试生成只开放给个人连接，调度池按解析出的配置行计，所以模态不在能力表里声明。
  provider_trial: {
    type: "provider_trial",
    modelKind: null,
    stage: "project",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // 纯本地渲染，与 tts_generation 共用分镜音频序列键。
  audio_candidate_edit: {
    type: "audio_candidate_edit",
    modelKind: null,
    stage: "audio",
    availability: "public",
    creatableEntrypoints: ["page_route"],
    agentCreatable: false,
    legacyDrain: false,
  },
  // ── 场景专用任务类型 ────────────────────────────────────────────────────────
  //
  // 这些类型在枚举里已声明，但 `registerWorkers` 没有为它们注册 worker。任务中心只派发有 worker
  // 的类型，所以这类行会一直停在 `pending`——不派发、不失败、也不超时。在 worker 存在前保持
  // `disabled`，让失败以入口的明确拒绝发生，而不是静默挂起。开放任何一条都会让
  // `workerCoverage.test.ts` 失败。
  // 场景归属：video_course
  lesson_plan_generation: {
    type: "lesson_plan_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  slide_generation: {
    type: "slide_generation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  avatar_generation: {
    type: "avatar_generation",
    modelKind: null,
    stage: "asset",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // 场景归属：ad_series
  concept_generation: {
    type: "concept_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  variant_generation: {
    type: "variant_generation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // 场景归属：game_video
  level_generation: {
    type: "level_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  gameplay_capture: {
    type: "gameplay_capture",
    modelKind: null,
    stage: "video",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  branch_design_generation: {
    type: "branch_design_generation",
    modelKind: null,
    stage: "script",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  branch_assembly: {
    type: "branch_assembly",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason: SCENARIO_TASK_DISABLED_REASON,
    noWorker: true,
  },
  // ── 统一生产运行任务 ────────────────────────────────────────────────────────
  //
  // ProductionRun 操作的每个入队单元都走这个类型：reconcile 把操作意图冻结进 TaskCenter，
  // 生产运行 worker 执行后回报。它的入口是 `worker_internal`——运行由服务端创建，不接受页面路由
  // 或 Agent 工具。生产运行 coordinator 注册真实 worker 之前保持完全关闭：开放需要 worker 证据，
  // 不是把一个 availability 改成 public。
  production_operation: {
    type: "production_operation",
    modelKind: null,
    stage: "production",
    availability: "disabled",
    creatableEntrypoints: [],
    agentCreatable: false,
    legacyDrain: false,
    disabledReason:
      "Production run operations have no registered worker in this build yet. The worker_internal entrypoint opens when the production run coordinator is wired.",
    noWorker: true,
  },
} as const satisfies Record<TaskType, TaskCapability>;

/**
 * 枚举里已声明、但真实 worker 尚未实现的类型（`availability === "disabled"` 且 `noWorker === true`）。
 * workers 模块为它们注册抛错占位，行若真被入队会得到可读错误，而不是一直挂着。
 * `apps/web/src/lib/server/workerCoverage.test.ts` 与 `apps/web/src/lib/scenarios/registry.test.ts`
 * 都按这个常量取名与取值。
 */
export const SCENARIO_TASK_TYPES_WITHOUT_WORKER = allTaskCapabilities()
  .filter((capability) => capability.availability === "disabled" && capability.noWorker === true)
  .map((capability) => capability.type);

/**
 * 「重启 / 租约过期可续跑」的任务类型（D-214）。任务中心回收失主的 running 行时，这些类型退回
 * `pending` 并写 {@link HOST_RECOVERY_PAYLOAD_KEY} 标记，而不是落 `cancelled`；其余类型仍取消。
 * 只有执行已按「同任务同工作单元」checkpoint 幂等、且续跑前能先对账的类型才可加入：
 * `video_generation`：回执 checkpoint、`billingReference` 去重、远端作业对账。
 * `image_refinement` / `image_grid_split`：每阶段都有持久化事实，候选登记按 `derivation_key` 幂等。
 * `reference_breakdown`：每个工作单元落库，无远端异步作业也无计费，重做最多重复一个单元。
 * `audio_candidate_edit`：纯本地确定性渲染，输出确定名、登记按 `derivation_key` 幂等。
 * 明确不加：`speech_transcription`（重启取消，用户从块 checkpoint 续）、`project_archive_import`
 * （重启取消，经任务重试重跑）、`provider_trial`（真实付费请求不可重放）。
 */
export const HOST_RESUMABLE_TASK_TYPES: readonly TaskType[] = [
  "video_generation",
  "image_refinement",
  "image_grid_split",
  "reference_breakdown",
  "audio_candidate_edit",
];

/** 同一任务最多被退回续跑的次数（自评：覆盖开发服务器 HMR 连续几次回收，又不会无限投递）。 */
export const HOST_RECOVERY_MAX_ATTEMPTS = 3;

/** 回收标记写在任务 `payload` 里的键。 */
export const HOST_RECOVERY_PAYLOAD_KEY = "hostRecovery";

/**
 * 回收来源：启动时回收他 owner 的行（restart）、运行期心跳超时回收（lease_expired），
 * 或恢复循环对账确认「网关从未收到该提交」后把已失败的任务重新入队（reconciled_absent）。
 */
export type HostRecoveryReason = "restart" | "lease_expired" | "reconciled_absent";

/** 合法的回收来源；读标记时据此校验，新增来源只改这里与类型。 */
const HOST_RECOVERY_REASONS: readonly HostRecoveryReason[] = [
  "restart",
  "lease_expired",
  "reconciled_absent",
];

/** 任务被回收续跑的标记；`count` 是累计退回次数。 */
export interface HostRecoveryMarker {
  count: number;
  reason: HostRecoveryReason;
  /** 最近一次回收的时间（epoch ms）。 */
  at: number;
}

/** 该类型是否声明为重启可续跑。 */
export function isHostResumableTaskType(type: string): boolean {
  return (HOST_RESUMABLE_TASK_TYPES as readonly string[]).includes(type);
}

/**
 * 读任务 payload 里的回收标记；没有或形状不对返回 null。
 * worker 据此判断「这是回收续跑」，必须先对账再决定提交，不得当作首次提交。
 */
export function readHostRecoveryMarker(
  payload: Record<string, unknown> | null | undefined,
): HostRecoveryMarker | null {
  const raw = payload?.[HOST_RECOVERY_PAYLOAD_KEY];
  if (!raw || typeof raw !== "object") return null;
  const { count, reason, at } = raw as Record<string, unknown>;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return null;
  if (!(HOST_RECOVERY_REASONS as readonly unknown[]).includes(reason)) return null;
  return { count, reason: reason as HostRecoveryReason, at: typeof at === "number" ? at : 0 };
}

/** 按类型取能力声明；`type` 已是 `TaskType`，这里直接查表，不做运行时校验。 */
export function taskCapability(type: TaskType): TaskCapability {
  return TASK_CAPABILITIES[type];
}

/**
 * 解析任务消费的模型模态，供默认模型选择、任务展示、重试与连接忙碌状态共用。
 *
 * `type` 声明为 string：调用方拿到的可能是持久化行里的旧值，不在枚举里时返回 null 而不是抛错。
 * 只有 `prompt_generation` 需要按目标分叉——目标是 `video_track` 时用 video 模型，其余目标走 text；
 * 其余任务的模态与目标无关。
 */
export function modelKindForTask(input: {
  type: string;
  relatedObjectKind?: string | null;
}): ModelKind | null {
  const parsed = TaskTypeSchema.safeParse(input.type);
  if (!parsed.success) return null;
  if (parsed.data === "prompt_generation" && input.relatedObjectKind === "video_track") {
    return "video";
  }
  return taskCapability(parsed.data).modelKind;
}

/** 取任务类型的可用性；只关心「能不能建」时用它，不必取整条能力声明。 */
export function taskAvailability(type: TaskType): TaskAvailability {
  return taskCapability(type).availability;
}

/** 全部能力声明，与 `TaskType` 一一对应；用于遍历校验与任务列表分组。 */
export function allTaskCapabilities(): TaskCapability[] {
  return Object.values(TASK_CAPABILITIES);
}

/**
 * 创建门禁：先按 `availability` 拒绝 legacy（回 `legacy_task_type` 与替代物）和
 * disabled（回 `disabled_task_type` 与原因），再检查入口是否在 `creatableEntrypoints` 里
 * （回 `wrong_entrypoint` 与期望入口列表）；通过时返回能力声明。
 *
 * 纯函数，不查库、不鉴权、不判项目归属——调用方（如 web 侧 `assertTaskEntrypoint`）
 * 要自己先做隔离校验。
 */
export function assertTaskCreatable(input: {
  type: TaskType;
  entrypoint: TaskEntrypoint;
}): TaskCreationPolicy {
  const capability = taskCapability(input.type);
  if (capability.availability === "legacy") {
    return {
      ok: false,
      error: {
        code: "legacy_task_type",
        type: input.type,
        replacement: capability.replacement ?? "Use the supported replacement entrypoint.",
      },
    };
  }
  if (capability.availability === "disabled") {
    return {
      ok: false,
      error: {
        code: "disabled_task_type",
        type: input.type,
        reason: capability.disabledReason ?? "This task type is disabled.",
      },
    };
  }
  if (!capability.creatableEntrypoints.includes(input.entrypoint)) {
    return {
      ok: false,
      error: {
        code: "wrong_entrypoint",
        type: input.type,
        expected: capability.creatableEntrypoints,
      },
    };
  }
  return { ok: true, capability };
}
