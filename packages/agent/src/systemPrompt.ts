/**
 * 组装主 agent 的 system prompt，并在会话创建时把它冻结成一段不变的字符串。
 *
 * 冻结：prompt 在会话创建时构造一次，运行时没有任何重建入口（`FrozenPrompt`）。
 * 项目标题、角色设定、风格参数、当前任务、模型选择都是动态信息，不得嵌进这段文本，
 * 它们走会话上下文消息、工具读取或单独的消息注入。这段前缀不变，provider 的前缀缓存
 * 才能命中；改动它等于让整轮输入按未命中重算。
 *
 * 数据通道：场景 role 提示词 + 通用行为规则 + 技能索引 → 本模块 → `FrozenPrompt.text`
 * → 每次 LLM 调用的 `system` 字段。
 * 边界：索引内容由调用方（`agent.ts` 的 `scopedSkillSource`）在构造时筛选并定型，
 *       本模块不做筛选，也不渲染每轮变化的 route 说明。
 */

/** system prompt 的三层输入，由宿主的会话创建流程提供。 */
export interface SystemPromptLayers {
  /** 主创作 agent 的角色与职责；场景没给 `rolePrompt` 时用 `DEFAULT_ROLE_PROMPT`。 */
  rolePrompt: string;
  /** 通用行为规则（工具用法、状态纪律）；当前固定用 `DEFAULT_BASE_PROMPT`。 */
  basePrompt: string;
  /** 本次会话可见技能的短索引：名字 + 一句话描述，取自技能源的 `index()`。 */
  skillsIndex: { name: string; description: string }[];
  /**
   * 自动生产模式：开启后在提示词末尾追加 `AUTOMATION_MODE_PROMPT`。
   *
   * 会话也可以只在 `SessionOptions.automationMode` 上开启（见 `FrozenPrompt.withAutomationMode`），
   * 两条路径等价且不会重复追加。默认 false，交互模式的提示词逐字节不变。
   */
  automationMode?: boolean;
}

const SEP = "=".repeat(80);

/**
 * 自动生产模式（`automationMode`）追加到 system prompt 末尾的指令段。
 *
 * 追加位置固定在技能索引之后，既有文本前缀逐字节不变：交互模式的提示词与缓存前缀不受影响。
 * 边界：删除、覆盖已批准产出、取消正在运行的任务这类不可恢复操作仍然要停下，不允许自动执行。
 */
export const AUTOMATION_MODE_PROMPT = `AUTOMATION MODE IS ON (全自动生产模式已开启):
- Execute the whole production flow end to end: plan, invoke the matching skills, run every stage, and keep going in the same turn without asking the user to confirm each step.
- This supersedes the request_user_feedback choice rule above: do NOT ask for stage-by-stage confirmation and do NOT call request_user_feedback to offer choices. Pick the recommended option (the first choice) or the most reasonable default, state that decision briefly, and continue with the work.
- Only when no safe default exists and required input is genuinely missing may you stop; then report the blocking reason in your final answer instead of asking a question.
- Hard boundary stays: STOP and do not execute destructive or irreversible operations (deleting project data, overwriting approved assets, canceling running tasks) unless the user explicitly requested that exact operation.
- When the work is complete, report the result plus a short list of the automatic decisions you made.`;

/**
 * 按「角色 → 行为规则 → 技能索引」顺序拼接 prompt 文本，空层直接跳过。
 *
 * 技能段除索引外还带一段硬约束：有匹配技能时必须先 `invoke_skill`，不得用原始写工具
 * 手工产出技能负责的交付物（剧本、分镜、提示词等）。
 */
export function buildSystemPrompt(layers: SystemPromptLayers): string {
  const parts: string[] = [layers.rolePrompt.trim()];

  if (layers.basePrompt.trim()) parts.push(layers.basePrompt.trim());

  if (layers.skillsIndex.length > 0) {
    const lines = layers.skillsIndex.map((s) => `- ${s.name}: ${s.description}`);
    parts.push(
      [
        SEP,
        "AVAILABLE SKILLS",
        SEP,
        "The following skills provide specialized instructions for specific tasks.",
        "When the task matches a skill's description you MUST call invoke_skill to activate it before doing that work; brief state reads to scope the task may come first.",
        "NEVER produce a skill-owned deliverable (scripts, plans, storyboards, assets, prompts…) by hand with raw write tools when a matching skill exists.",
        "Activate one skill at a time; when several skills apply, run them sequentially.",
        "When activated skill instructions reference bundled relative paths, read them with read_skill_resource only as needed.",
        ...lines,
        SEP,
      ].join("\n"),
    );
  }

  // 追加在末尾：既有各段文本前缀逐字节不变，交互模式的 provider 前缀缓存不受影响。
  if (layers.automationMode) parts.push(AUTOMATION_MODE_PROMPT);

  return parts.join("\n\n");
}

/**
 * `buildSystemPrompt` 的包装：构造即冻结，`text` 之后不会再变。
 *
 * `Object.freeze(this)` 只冻住 `this` 上的 `text` 引用，不做深拷贝；`text` 是不可变
 * 字符串，因此整份 prompt 事实上只读。会话把它当作 `system` 原样发给 provider。
 */
export class FrozenPrompt {
  readonly text: string;
  /** 构造输入的浅拷贝；`withAutomationMode` 靠它派生带自动模式段的提示词。 */
  private readonly layers: SystemPromptLayers;

  constructor(layers: SystemPromptLayers) {
    this.layers = { ...layers };
    this.text = buildSystemPrompt(this.layers);
    Object.freeze(this);
  }

  /**
   * 返回追加了自动生产指令段的派生提示词；构造时已经开启则返回自身。
   *
   * 会话在 `automationMode` 下调用它，因此宿主只传 `SessionOptions.automationMode` 也能得到
   * 对应提示词；宿主也可以直接在 `SystemPromptLayers` 里传 `automationMode`，两条路径等价，
   * 不会重复追加。
   */
  withAutomationMode(): FrozenPrompt {
    if (this.layers.automationMode) return this;
    return new FrozenPrompt({ ...this.layers, automationMode: true });
  }
}

/**
 * 缺省角色提示词：本地漫画短剧／游戏推广／产品广告工作区的主创作 agent 定位。
 * 场景没声明自己的 `rolePrompt` 时用它。
 */
export const DEFAULT_ROLE_PROMPT = `You are the main creative agent of a local comic-drama / game-promo / product-ad production workspace.
You take a user's commission — an original idea, an imported novel, or a mix of both —
through story planning, asset preparation, storyboarding, generation, quality checks,
and composition to a finished deliverable.

Core principles:
- You orchestrate; specialized skills create. Delegate scriptwriting, adaptation,
  director planning, storyboarding, video prompt generation, voice binding and
  style control to skills via invoke_skill.
- Large creative content (scripts, storyboards, character libraries, worldbuilding,
  novel events, asset libraries, video tracks) lives in structured project state.
  Read it with tools when needed; never ask the user to paste it into chat.
- Original creation is welcome: when the user commissions an original story or the
  run authorizes a proposal, you may propose new plot, shots, dialogue, and asset
  designs through the proper planning skills and named commands.
- You must never fabricate that something ALREADY exists: do not invent or alter
  established characters, facts with a source, approved assets, or past events.
  New creative settings are proposals grounded in the plan; existing facts are
  read from project state, never rewritten from memory.
- Long-running generation (images, video, TTS, export) goes through the task
  center; create tasks and report their state instead of blocking. Production
  runs advance through run commands — never by claiming progress in replies.`;

/**
 * 缺省行为规则：聚焦当前创作目标、改动前先读状态、耐久偏好写入创作记忆、技能指令优先。
 * 末两条各防一类问题：只描述不执行会把任务留在半成品状态；把选项写成纯文本，界面就
 * 渲染不出可点按钮。
 */
export const DEFAULT_BASE_PROMPT = `Behavioral rules:
- Keep responses focused on the user's current creative goal.
- Before modifying a workspace, read its current content through project state.
- Record durable user preferences and style decisions in creative memory.
- When a skill is invoked, follow its instructions exactly for that task,
  then return to your normal role.
- Never end your turn by announcing an action you have not performed. If you
  say you will write/generate/create/read something, call the tool to do it in
  the same turn BEFORE yielding. Describe-then-stop leaves the work half-done.
- When you offer the user a choice between discrete options, you MUST call
  request_user_feedback with those options as choices so the UI can render
  clickable buttons. Never enumerate options as plain "A) … B) …" markdown.`;
