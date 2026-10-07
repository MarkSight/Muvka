/**
 * 阶段能力目录：场景能拼装的最小能力单元的唯一定义点。每一项都对应 /p/[projectId]/<id> 下真实存在的
 * 页面；管理端只能组合这些能力，不能凭空造新的（新增能力要落代码：页面 + 这里一条目录项）。
 *
 * 不变量：
 *   1. 阶段 id 必须与路由目录同名，由 `stageRoutes.test.ts` 按文件系统核对。
 *   2. 内置阶段（`STAGE_CAPABILITIES`）优先于插件阶段：同 id 的插件注册会被拒绝。
 * 边界：插件数组 `scenarioStagePlugins` 是模块级可变状态，只有本文件是它的 owner；
 * `lib/scenarios/registry.ts` 负责把目录项组合成场景，本文件不引用任何场景。
 * 不引 React/Node 模块，客户端组件与服务端代码都能 import。
 */

/** `/overview` 返回的内容计数键；命中非零计数就把对应阶段标成「已开始」。 */
export type OverviewCountKey =
  | "chapters"
  | "scriptEpisodes"
  | "storyboards"
  | "canvases"
  | "assets"
  | "tasks";

/** 一个内置阶段能力。 */
export interface StageCapability {
  /** /p/[projectId]/ 下的路由段，如 "novel"；也是场景配置里引用阶段用的 id。 */
  id: string;
  /** 导航文案的 i18n 字典键。 */
  labelKey: string;
  /** lucide 图标名；由 UI 层映射成组件，见 `./icons`。 */
  icon: string;
  /** 组合进场景时是否默认带出 Agent 对话面板。 */
  defaultPanel: boolean;
  /** 可选：用 `/overview` 的哪个计数判断这个阶段「已开始」。 */
  countKey?: OverviewCountKey;
  /**
   * 可选：管理员专属阶段。置真后导航只对系统管理员渲染，普通用户（含管理员的用户预览态）看不到入口。
   *
   * 只控制「可见性」，不是访问控制——页面本身仍可直达，读写权限由各自接口判定（如「技能」页的写操作
   * 要求系统管理员，见 `app/p/[projectId]/skills/page.tsx` 的 D-024）。
   */
  adminOnly?: boolean;
}

/**
 * 插件阶段能力：在基础字段上加了渲染模式，让场景注册内置 8 个之外的阶段。
 *
 * 注意：`renderMode` 与 `embeddedComponent` 目前没有消费方——`composeScenario` 只取
 * id/labelKey/icon/countKey，插件阶段实际都按内置路由渲染；`embeddedComponent` 全仓既无写入也无读取。
 * 现在登记的插件都是 `"builtin"`，所以行为与字段声明一致。
 */
export interface StagePluginCapability extends StageCapability {
  /** 渲染方式：`builtin` 走 Next.js 页面，`embedded` 预留为自定义组件。 */
  renderMode: "builtin" | "embedded";
  /** 预留：`embedded` 模式要加载的组件路径。 */
  embeddedComponent?: string;
}

/** 内置阶段；顺序只影响管理端列可选阶段的展示次序，导航顺序由场景配置里的 `stages` 决定。 */
export const STAGE_CAPABILITIES: StageCapability[] = [
  { id: "agent", labelKey: "agent", icon: "bot", defaultPanel: false },
  { id: "novel", labelKey: "novel", icon: "book-open", defaultPanel: true, countKey: "chapters" },
  {
    id: "script",
    labelKey: "script",
    icon: "scroll-text",
    defaultPanel: true,
    countKey: "scriptEpisodes",
  },
  {
    id: "production",
    labelKey: "production",
    icon: "clapperboard",
    defaultPanel: true,
    countKey: "storyboards",
  },
  {
    id: "canvas",
    labelKey: "canvas",
    icon: "layout-dashboard",
    defaultPanel: false,
    countKey: "canvases",
  },
  { id: "tasks", labelKey: "tasks", icon: "list-checks", defaultPanel: false, countKey: "tasks" },
  // 技能是系统级能力目录的管理页（不按项目隔离），普通用户不该在导航里看到入口。
  {
    id: "skills",
    labelKey: "skills",
    icon: "sparkles",
    defaultPanel: false,
    adminOnly: true,
  },
  { id: "assets", labelKey: "assets", icon: "boxes", defaultPanel: false, countKey: "assets" },
];

/**
 * 一个阶段对当前身份是否可见：目录里标了 `adminOnly` 的阶段只对系统管理员渲染。
 *
 * 未知 id（插件阶段没登记、场景配置引用了已下线的能力）按可见处理，避免因目录缺项把正常入口藏掉。
 * 纯函数，不引场景与 React，导航与服务端都能用。
 */
export function isStageVisibleTo(stageId: string, isAdmin: boolean): boolean {
  return isAdmin || !findStageCapability(stageId)?.adminOnly;
}

/** 查一个阶段 id 的能力定义；内置优先，找不到才看插件表，都没有返回 undefined。 */
export function findStageCapability(id: string): StageCapability | undefined {
  return (
    STAGE_CAPABILITIES.find((stage) => stage.id === id) ??
    scenarioStagePlugins.find((stage) => stage.id === id)
  );
}

/** 阶段 id 是否已注册（内置或插件）；场景配置的保存边界用它拒绝未知阶段。 */
export function isKnownStageId(id: string): boolean {
  return (
    STAGE_CAPABILITIES.some((stage) => stage.id === id) ||
    scenarioStagePlugins.some((stage) => stage.id === id)
  );
}

/**
 * 插件阶段表；模块级可变数组，场景注册进来后本进程内一直有效。
 *
 * 注册语句写在 {@link registerStagePlugin} 声明之前，靠函数声明提升才成立——改成箭头函数常量会在这里
 * 触发「未初始化」错误。
 */
export const scenarioStagePlugins: StagePluginCapability[] = [];

// 给 game_video 分支场景登记的 branch_map 阶段。
registerStagePlugin({
  id: "branch_map",
  labelKey: "branchMap",
  icon: "git-branch",
  defaultPanel: false,
  renderMode: "builtin",
  countKey: "scriptEpisodes",
});

// 游戏宣发用的阶段先在这里登记，页面实现随各自的入口页任务落地，能力组合与页面解耦。
registerStagePlugin({
  id: "promo_batch",
  labelKey: "promoBatch",
  icon: "layers",
  defaultPanel: false,
  renderMode: "builtin",
  countKey: "tasks",
});

registerStagePlugin({
  id: "delivery",
  labelKey: "delivery",
  icon: "package-check",
  defaultPanel: false,
  renderMode: "builtin",
});

/**
 * 登记一个插件阶段。
 *
 * id 已被内置或插件占用时返回 false 且不改表——不覆盖、不报错，重复调用是安全的。
 */
export function registerStagePlugin(plugin: StagePluginCapability): boolean {
  if (isKnownStageId(plugin.id)) return false;
  scenarioStagePlugins.push(plugin);
  return true;
}

/**
 * id 是否是插件阶段（内置不算）。
 *
 * 目前没有调用方，保留给「插件阶段与内置阶段要分别处理」的场景。
 */
export function isRegisteredPlugin(id: string): boolean {
  return scenarioStagePlugins.some((stage) => stage.id === id);
}
