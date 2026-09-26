/**
 * 文件型技能的加载器：把每个技能目录下的 SKILL.md 解析成 `LoadedSkill`，
 * 校验工具契约，并按启用状态给出模型可见的技能索引与随包资源读取。
 *
 * 一个技能 = 一个目录 + 一份 SKILL.md：
 *
 *   ---
 *   name: story-skeleton
 *   description: Build the story skeleton from the chapter event table
 *   execution: inject
 *   ---
 *   ...markdown instructions...
 *
 * 数据通道：内置库与用户/项目技能目录 → `findSkillFiles` 扫描 → 本模块解析 →
 * `FileSkillSource` 持有 → agent 会话（`invoke_skill` / 系统提示词索引）与管理界面。
 * 技能可被查看、编辑、启停，并按内容 md5 记版本；它从不进核心工具 schema，模型只能经
 * `invoke_skill` 触达。
 *
 * 契约字段与 SKILL.md 的对应（来源 `docs/ARCHITECTURE.md`「Skill 和工具契约」）：
 * - `allowed-tools` 只表示权限，不得当作完成条件；
 * - `required-tools` 是完成前必须成功提交的工具；
 * - `completion: tool_commit` 表示必需工具首次成功后由宿主结束该技能，不靠模型主动停；
 * - 轮次、调用与输出预算不由本文件解析，归 agent 会话与 LLM 调用层。
 *
 * 不变量：`name` 必须等于所在目录名（严格模式直接抛错，宽松模式降级为 warning）；
 * 契约校验报 error 的技能不 enabled，也不进模型索引。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Skill,
  SkillResources,
  SkillSource,
  SkillWorkflowMetadata,
  ToolCatalogEntry,
} from "@markartland/agent";
import { z } from "zod";
import { validateSkillToolContracts } from "./contracts.js";

/**
 * 技能名契约：小写字母、数字与连字符，1～64 字符；首尾不得是连字符，也不允许连续连字符。
 * 严格解析还会要求它与技能所在目录同名（见 {@link parseSkillFile}）。
 */
const SkillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/)
  .refine((name) => !name.startsWith("-") && !name.endsWith("-"), {
    message: "Skill name must not start or end with a hyphen",
  })
  .refine((name) => !name.includes("--"), {
    message: "Skill name must not contain consecutive hyphens",
  });

const StringListSchema = z.union([z.string(), z.array(z.string())]);
const WorkflowStageValueSchema = z.enum([
  "project",
  "novel",
  "script",
  "production",
  "asset",
  "storyboard",
  "canvas",
  "video",
  "audio",
  "review",
  "delivery",
  "all",
]);
const WorkflowRoleListSchema = z.union([
  z.enum(["planner", "executor", "supervisor"]),
  z.array(z.enum(["planner", "executor", "supervisor"])),
]);
/**
 * 工作流元数据（`markartland` 段）：声明技能属于哪个阶段、什么角色、何种完成契约。
 * 供 `workflowPolicy` 做可见性与可调用性收窄——它只能缩窄业务语义，不能放宽工具权限。
 * 注意 `completion` 在此是工作流完成类型，与顶层 `completion`（模型响应 / tool_commit）
 * 是两回事。
 */
const MarkArtLandSkillSchema = z
  .object({
    stage: z
      .enum([
        "project",
        "novel",
        "script",
        "production",
        "asset",
        "storyboard",
        "canvas",
        "video",
        "audio",
        "review",
        "delivery",
        "all",
      ])
      .optional(),
    stages: z.union([WorkflowStageValueSchema, z.array(WorkflowStageValueSchema)]).optional(),
    role: z.enum(["planner", "executor", "supervisor"]).optional(),
    roles: WorkflowRoleListSchema.optional(),
    skillKind: z
      .enum(["router", "constraint", "planner", "executor", "generator", "supervisor"])
      .optional(),
    completion: z.enum(["answer", "state_write", "task_enqueue", "review_report"]).optional(),
  })
  .optional();

/**
 * SKILL.md 的 frontmatter 形状（严格模式）。字段分三组：Agent Skills 官方字段
 * （`name`/`description`/`license`/`compatibility`）、本仓库的 MarkArtLand 工作流元数据
 * （`markartland`，只能收窄业务语义，不得放宽工具权限）、以及工具与执行契约字段
 * （`allowed-tools` 权限、`required-tools` 完成提交、`disallowed-tools` 黑名单、
 * `execution`、`completion`）。解析结果原样带进 `LoadedSkill`。
 */
const FrontmatterSchema = z.object({
  name: SkillNameSchema,
  /** 模型索引里给模型看的技能用途说明；超过 1024 字符直接判为非法。 */
  description: z.string().min(1).max(1024),
  license: z.string().min(1).optional(),
  compatibility: z.string().min(1).max(500).optional(),
  metadata: z.record(z.unknown()).default({}),
  markartland: MarkArtLandSkillSchema,
  /** 允许调用的工具，只是权限清单，不得推导成完成条件。 */
  "allowed-tools": StringListSchema.optional(),
  /** 完成前必须成功提交的工具；每个名字都得同时出现在 `allowed-tools` 里。 */
  "required-tools": StringListSchema.optional(),
  /** 显式禁用的工具；与 `allowed-tools` 冲突会被契约校验判错。 */
  "disallowed-tools": StringListSchema.optional(),
  /** 追加到模型索引条目的「何时使用」说明，见 {@link skillCatalogDescription}。 */
  when_to_use: z.string().min(1).optional(),
  "argument-hint": z.string().min(1).optional(),
  arguments: StringListSchema.optional(),
  /** `false` 时用户不能用 `/skill` 直接调用，但仍可被模型或宿主使用。 */
  "user-invocable": z.boolean().default(true),
  // 以下 context/agent/model/effort/paths/shell/hooks 是兼容外部 Skill 生态的字段：
  // 解析后原样带出，除 `paths` 供界面展示、`context: "fork"` 影响执行模式外，运行时忽略。
  context: z.string().min(1).optional(),
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  paths: StringListSchema.optional(),
  shell: z.enum(["bash", "powershell"]).optional(),
  /** 运行时不消费；内置技能不得声明 hooks（`contracts.test.ts` 断言为 undefined）。 */
  hooks: z.unknown().optional(),
  /** `true` 表示只作参考材料：不进模型索引，也不要求声明 `allowed-tools`。 */
  "disable-model-invocation": z.boolean().default(false),
  /** `inject` 展开进主会话，`subagent` 在隔离子会话里跑，见 {@link executionMode}。 */
  execution: z.enum(["inject", "subagent"]).optional(),
  /** `tool_commit`：必需工具首次成功后由宿主结束该技能，不再等模型复述。 */
  completion: z.enum(["model_response", "tool_commit"]).optional(),
  enabled: z.boolean().default(true),
});

/** 宽松模式：`name`/`description` 不合规范只记 warning，好让管理界面仍能展示问题技能。 */
const LenientFrontmatterSchema = FrontmatterSchema.extend({
  name: z.string().min(1),
  description: z.string().min(1),
  compatibility: z.string().min(1).optional(),
});

/**
 * 一个已解析的技能：`Skill` 的运行时字段加上文件来源信息。
 * `md5` 是全文件内容哈希，provider 技能引用缓存按它判新旧（内容变了要重新上传）；
 * `rootDir` 是解析资源路径的基准目录。
 * `isOverview` 与 `hasChildSkills` 同值，都表示该目录下还有子技能。
 */
export interface LoadedSkill extends Skill {
  /** SKILL.md 的绝对路径，同时用作诊断与界面里的技能标识。 */
  path: string;
  md5: string;
  rootDir: string;
  resources: SkillResources;
  /** 技能包内除 SKILL.md 外的全部文件，相对技能目录、`/` 分隔、已排序。 */
  files: string[];
  /** 相对发现根目录的技能目录路径，界面上按它分树。 */
  relativePath: string;
  packagePath?: string;
  isOverview: boolean;
  hasChildSkills: boolean;
}

/** 加载或契约校验的一条诊断；`code` 是稳定标识，`severity=error` 会让技能不可调用。 */
export interface SkillDiagnostic {
  path: string;
  severity: "warning" | "error";
  code: string;
  message: string;
  skillName?: string;
}

/**
 * 严格解析一份 SKILL.md：frontmatter 必须齐全，`name` 必须与所在目录同名，否则抛错。
 * 只用于单文件校验场景（如契约测试）；批量加载走 {@link parseSkillFileLenient}，坏文件
 * 记诊断而不中断。`raw` 同时进 md5，改一个字符就会换版本。
 */
export function parseSkillFile(raw: string, path: string): LoadedSkill {
  const match = raw.match(
    /^(?:# production_v1:\s*\S+\r?\n\s*)?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/,
  );
  if (!match) throw new Error(`Skill file missing frontmatter: ${path}`);
  const [, fmText = "", body = ""] = match;

  const fm = parseFrontmatter(fmText);

  const parsed = FrontmatterSchema.parse(fm);
  const rootDir = dirname(path);
  const parentName = basename(rootDir);
  if (parentName !== parsed.name) {
    throw new Error(
      `Skill name '${parsed.name}' must match parent directory '${parentName}': ${path}`,
    );
  }
  return loadedSkillFromParsed(parsed, body, raw, path);
}

/**
 * 从磁盘加载技能的 `SkillSource` 实现：持有全部已解析技能、加载诊断与启停覆盖。
 *
 * 同类目重名时后面的 root 覆盖前面的（宿主按「内置库 → 用户目录 → 项目目录」传 roots，
 * 于是用户与项目技能可以遮蔽内置技能）。技能重名只按 `name` 判定，与目录位置无关。
 * 全部状态在内存里，`reload` 会整体重建；不缓存文件内容，每次读盘。
 */
export class FileSkillSource implements SkillSource {
  private skills = new Map<string, LoadedSkill>();
  private loadDiagnostics: SkillDiagnostic[] = [];
  private invalidContracts = new Set<string>();
  private toolCatalog?: ToolCatalogEntry[];
  /** 运行时的启停覆盖，由宿主从 `skill_registry` 表读出后写入；不写回技能文件。 */
  private overrides = new Map<string, boolean>();

  /**
   * 建实例时立刻 `reload` 一次。`roots` 按优先级从低到高传，后者同名覆盖前者。
   * 传了 `toolCatalog` 才会做工具契约校验，否则只做语法与命名检查。
   */
  constructor(
    private readonly roots: string[],
    options: { toolCatalog?: ToolCatalogEntry[] } = {},
  ) {
    this.toolCatalog = options.toolCatalog;
    this.reload();
  }

  /**
   * 换工具目录并整体重载。工具目录要等 registry 建好才知道，所以宿主先建本对象、
   * 再回填 catalog——契约校验依赖它。
   */
  setToolCatalog(toolCatalog: ToolCatalogEntry[] | undefined): void {
    this.toolCatalog = toolCatalog;
    this.reload();
  }

  /**
   * 重扫全部 root 并重建状态：单个坏技能只记诊断不进索引，不影响其他技能。
   * 契约 error 的技能名进 `invalidContracts`，`find`/`index` 会据此把它判为不可用。
   * 有工具目录时才跑契约校验；诊断跨技能累积在同一列表里。
   */
  reload(): void {
    this.skills.clear();
    this.loadDiagnostics = [];
    this.invalidContracts.clear();
    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      for (const candidate of findSkillFiles(root)) {
        const parsed = parseSkillFileLenient(readFileSync(candidate.file, "utf8"), candidate);
        this.loadDiagnostics.push(...parsed.diagnostics);
        if (parsed.skill) {
          const skill = parsed.skill;
          this.skills.set(skill.name, skill);
        }
      }
    }
    if (this.toolCatalog) {
      const contractDiagnostics = validateSkillToolContracts(
        [...this.skills.values()],
        this.toolCatalog,
      );
      this.loadDiagnostics.push(...contractDiagnostics);
      for (const diagnostic of contractDiagnostics) {
        if (diagnostic.severity === "error" && diagnostic.skillName) {
          this.invalidContracts.add(diagnostic.skillName);
        }
      }
    }
  }

  /** 当前全部诊断的快照（含加载语法与工具契约），供管理界面查看。 */
  diagnostics(): SkillDiagnostic[] {
    return [...this.loadDiagnostics];
  }

  /**
   * 覆盖某个技能的启停状态，只作用于本实例内存。
   * 宿主把它与 `skill_registry` 表同步；磁盘上的 SKILL.md 不变。
   */
  setEnabled(name: string, enabled: boolean): void {
    this.overrides.set(name, enabled);
  }

  /**
   * 按名字取技能，并算出调用方该看到的 enabled：
   * 契约 error 的技能一律不可用；否则以宿主覆盖值为准，没有覆盖就用文件里的 `enabled`。
   * 找不到返回 `undefined`（不是「被禁用」）。
   */
  find(name: string): LoadedSkill | undefined {
    const skill = this.skills.get(name);
    if (!skill) return undefined;
    const enabled = !this.invalidContracts.has(name) && (this.overrides.get(name) ?? skill.enabled);
    return { ...skill, enabled };
  }

  /**
   * 全部技能，含被禁用与契约报错的。`enabled` 只取宿主覆盖值或文件声明值，不含契约否决——
   * 要判断「能不能被模型调用」得用 {@link find} 或 {@link index}。
   */
  all(): LoadedSkill[] {
    return [...this.skills.values()].map((s) => ({
      ...s,
      enabled: this.overrides.get(s.name) ?? s.enabled,
    }));
  }

  /**
   * 喂给系统提示词的技能索引。四道过滤都要过：启用、无契约 error、未声明
   * `disable-model-invocation`、不是总览包。描述取 `description` + `when_to_use`。
   */
  index(): { name: string; description: string }[] {
    return this.all()
      .filter(
        (s) =>
          s.enabled &&
          !this.invalidContracts.has(s.name) &&
          !s.disableModelInvocation &&
          !s.isOverview,
      )
      .map((s) => ({ name: s.name, description: skillCatalogDescription(s) }));
  }

  /**
   * 读取技能包内的一份随包资源（progressive disclosure）。
   *
   * 只认技能自己声明的路径，并在 `rootDir` 内解析，因此 `../` 穿越和非声明文件都返回
   * `undefined`（技能被禁用、契约报错、文件不存在同样返回 `undefined`，调用方无法区分
   * 这几种情况）。返回内容按 UTF-8 读，仅供模型或界面查看，不执行。
   */
  async readResource(name: string, resourcePath: string) {
    const skill = this.find(name);
    if (!skill?.enabled) return undefined;
    const normalized = normalizeResourcePath(resourcePath);
    if (!normalized) return undefined;
    const declared = new Set([
      ...skill.resources.scripts,
      ...skill.resources.references,
      ...skill.resources.assets,
    ]);
    if (!declared.has(normalized)) return undefined;

    const absolute = resolve(skill.rootDir, normalized);
    if (!isInside(skill.rootDir, absolute) || !existsSync(absolute)) return undefined;
    return {
      skill: skill.name,
      path: normalized,
      content: readFileSync(absolute, "utf8"),
    };
  }
}

/** 扫描阶段定位到的一份 SKILL.md 及其在目录树里的位置信息。 */
interface SkillFileCandidate {
  /** SKILL.md 的绝对路径。 */
  file: string;
  /** 发起扫描的 root，用于算 `relativePath`。 */
  discoveryRoot: string;
  relativePath: string;
  /** 最近的上级技能包目录（界面按它把技能分组；没有则是 undefined）。 */
  packagePath?: string;
  hasChildSkills: boolean;
}

/**
 * 宽松解析：坏技能记 error 诊断并返回 `{ diagnostics }`（无 `skill`），不抛错，
 * 这样一次全量扫描不会因为一个坏文件而中断。缺 frontmatter、缺 `name`/`description`、
 * frontmatter 无法解析或不合 schema 都直接放弃该技能；命名不合规则只记 warning 并照常返回技能。
 */
function parseSkillFileLenient(
  raw: string,
  candidateOrPath: SkillFileCandidate | string,
): { skill?: LoadedSkill; diagnostics: SkillDiagnostic[] } {
  const candidate =
    typeof candidateOrPath === "string" ? candidateFromPath(candidateOrPath) : candidateOrPath;
  const path = candidate.file;
  const diagnostics: SkillDiagnostic[] = [];
  const match = raw.match(
    /^(?:# production_v1:\s*\S+\r?\n\s*)?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/,
  );
  if (!match) {
    diagnostics.push({
      path,
      severity: "error",
      code: "missing_frontmatter",
      message: `Skill file missing frontmatter: ${path}`,
    });
    return { diagnostics };
  }

  const [, fmText = "", body = ""] = match;
  let fm: Record<string, unknown>;
  try {
    fm = parseFrontmatter(fmText);
  } catch (err) {
    diagnostics.push({
      path,
      severity: "error",
      code: "unparseable_frontmatter",
      message: err instanceof Error ? err.message : `Unable to parse skill frontmatter: ${path}`,
    });
    return { diagnostics };
  }

  if (typeof fm.description !== "string" || fm.description.trim().length === 0) {
    diagnostics.push({
      path,
      severity: "error",
      code: "missing_description",
      message: `Skill file missing description: ${path}`,
    });
    return { diagnostics };
  }

  if (typeof fm.name !== "string" || fm.name.trim().length === 0) {
    diagnostics.push({
      path,
      severity: "error",
      code: "missing_name",
      message: `Skill file missing name: ${path}`,
    });
    return { diagnostics };
  }

  let parsed: z.infer<typeof LenientFrontmatterSchema>;
  try {
    parsed = LenientFrontmatterSchema.parse(fm);
  } catch (err) {
    diagnostics.push({
      path,
      severity: "error",
      code: "invalid_frontmatter",
      message: err instanceof Error ? err.message : `Invalid skill frontmatter: ${path}`,
    });
    return { diagnostics };
  }
  const rootDir = dirname(path);
  const parentName = basename(rootDir);
  diagnostics.push(...lenientNameDiagnostics(parsed.name, parentName, path));

  return {
    skill: loadedSkillFromParsed(parsed, body, raw, candidate),
    diagnostics,
  };
}

/**
 * 把已校验的 frontmatter 与正文组装成 `LoadedSkill`：归一化各列表字段、推导执行模式、
 * 扫随包资源与文件清单、算内容 md5。`isOverview` 与 `hasChildSkills` 同一个来源。
 */
function loadedSkillFromParsed(
  parsed: z.infer<typeof LenientFrontmatterSchema>,
  body: string,
  raw: string,
  candidateOrPath: SkillFileCandidate | string,
): LoadedSkill {
  const candidate =
    typeof candidateOrPath === "string" ? candidateFromPath(candidateOrPath) : candidateOrPath;
  const path = candidate.file;
  const rootDir = dirname(path);
  const execution = executionMode(parsed.execution, parsed.metadata, parsed.context);
  return {
    name: parsed.name,
    description: parsed.description,
    license: parsed.license,
    compatibility: parsed.compatibility,
    metadata: parsed.metadata,
    markartland: normalizeMarkArtLandSkill(parsed.markartland),
    allowedTools: normalizeToolList(parsed["allowed-tools"]),
    requiredTools: normalizeToolList(parsed["required-tools"]),
    disallowedTools: normalizeToolList(parsed["disallowed-tools"]),
    whenToUse: parsed.when_to_use,
    argumentHint: parsed["argument-hint"],
    arguments: normalizePlainList(parsed.arguments),
    userInvocable: parsed["user-invocable"],
    context: parsed.context,
    agent: parsed.agent,
    model: parsed.model,
    effort: parsed.effort,
    paths: normalizeCommaList(parsed.paths),
    shell: parsed.shell,
    hooks: parsed.hooks,
    // `source-only` 是仓库里的标记行（`# production_v1: source-only`），不是 YAML 元数据。
    // 这类技能要能加载、能被源码检查与迁移测试看到，但即使开发时直接指向源码树，
    // 也绝不能进模型索引。
    disableModelInvocation:
      parsed["disable-model-invocation"] || productionV1Marker(raw) === "source-only",
    execution,
    completion: parsed.completion,
    enabled: parsed.enabled,
    instructions: body.trim(),
    version: 1,
    path,
    rootDir,
    resources: discoverResources(rootDir),
    files: discoverPackageFiles(rootDir),
    relativePath: candidate.relativePath,
    packagePath: candidate.packagePath,
    isOverview: candidate.hasChildSkills,
    hasChildSkills: candidate.hasChildSkills,
    md5: createHash("md5").update(raw).digest("hex"),
  };
}

/**
 * 匹配 `# production_v1:` 标记行（该行可出现在文件任意位置，不限于首行）：
 * `keep` 表示这套技能仍在生产使用，`source-only` 表示只作源码留档
 * （见 `loadedSkillFromParsed` 里对它的处理）。
 */
function productionV1Marker(raw: string): "keep" | "source-only" | undefined {
  const marker = raw.match(/^# production_v1:\s*(keep|source-only)\s*$/m)?.[1];
  return marker === "keep" || marker === "source-only" ? marker : undefined;
}

/**
 * 归一化 `markartland` 元数据：把 `role`/`roles`、`stage`/`stages` 两种写法都摊平成数组，
 * 供 `workflowPolicy` 按角色阶段做可见性收窄。没声明则返回 `undefined`。
 */
function normalizeMarkArtLandSkill(
  value: z.infer<typeof MarkArtLandSkillSchema>,
): SkillWorkflowMetadata | undefined {
  if (!value) return undefined;
  return {
    ...value,
    roles: normalizePlainList(value.roles) as SkillWorkflowMetadata["roles"],
    stages: normalizePlainList(value.stages) as SkillWorkflowMetadata["stages"],
  };
}

/**
 * 宽松模式下的命名诊断：与目录不同名、超 64 字符、含非法字符、连字符位置错都只记 warning。
 * 记这些是为了让管理界面能把问题指出来，同时不挡住加载。
 */
function lenientNameDiagnostics(name: string, parentName: string, path: string): SkillDiagnostic[] {
  const diagnostics: SkillDiagnostic[] = [];
  if (name !== parentName) {
    diagnostics.push({
      path,
      skillName: name,
      severity: "warning",
      code: "name_directory_mismatch",
      message: `Skill name '${name}' does not match parent directory '${parentName}'`,
    });
  }
  if (name.length > 64) {
    diagnostics.push({
      path,
      skillName: name,
      severity: "warning",
      code: "name_too_long",
      message: `Skill name '${name}' exceeds 64 characters`,
    });
  }
  if (!/^[a-z0-9-]+$/.test(name)) {
    diagnostics.push({
      path,
      skillName: name,
      severity: "warning",
      code: "invalid_name_characters",
      message: `Skill name '${name}' contains characters outside lowercase letters, digits, and hyphens`,
    });
  }
  if (name.startsWith("-") || name.endsWith("-") || name.includes("--")) {
    diagnostics.push({
      path,
      skillName: name,
      severity: "warning",
      code: "invalid_name_hyphen",
      message: `Skill name '${name}' has invalid hyphen placement`,
    });
  }
  return diagnostics;
}

/** 扫一个 root，返回它下面所有 SKILL.md 候选；深层技能包排在其父包前面。 */
function findSkillFiles(root: string): SkillFileCandidate[] {
  const files: SkillFileCandidate[] = [];
  collectSkillFiles(root, root, undefined, files);
  return files;
}

/**
 * 递归收集 SKILL.md，返回该子树是否含技能（含自身）。后序推入，所以子技能先入列；
 * 一个目录既有 SKILL.md 又有子技能时，它自己也算总览包（`hasChildSkills=true`），
 * 子技能照常被收集。
 * 注意推入条目时 `packagePath` 用的是上级技能包：归属判定的对象是「最近的祖先技能目录」。
 */
function collectSkillFiles(
  root: string,
  dir: string,
  packagePath: string | undefined,
  out: SkillFileCandidate[],
): boolean {
  const skillFile = join(dir, "SKILL.md");
  const hasSkillFile = existsSync(skillFile);
  const relativeDir = normalizeRelativePath(relative(root, dir)) || basename(dir);
  const nextPackagePath = hasSkillFile ? relativeDir : packagePath;
  let hasChildSkills = false;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || shouldSkipDiscoveryDir(entry.name)) continue;
    if (collectSkillFiles(root, join(dir, entry.name), nextPackagePath, out)) {
      hasChildSkills = true;
    }
  }

  if (hasSkillFile) {
    out.push({
      file: skillFile,
      discoveryRoot: root,
      relativePath: relativeDir,
      packagePath,
      hasChildSkills,
    });
  }

  return hasSkillFile || hasChildSkills;
}

/** 扫描时跳过的目录：依赖、版本库与构建产物，它们下面不会有技能。 */
function shouldSkipDiscoveryDir(name: string): boolean {
  return name === "node_modules" || name === ".git" || name === "dist" || name === ".next";
}

/**
 * 单个文件路径转成扫描候选（供 `parseSkillFile`/测试按路径直接解析用）。
 * 该路径的上级目录就是它的 root，也没有子技能信息，故 `hasChildSkills` 恒为 false。
 */
function candidateFromPath(path: string): SkillFileCandidate {
  const rootDir = dirname(path);
  return {
    file: path,
    discoveryRoot: rootDir,
    relativePath: basename(rootDir),
    hasChildSkills: false,
  };
}

/** 把 Windows 路径分隔符换成 `/`，让技能内部路径与平台无关。 */
function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** 只解析 frontmatter 文本（不含 `---` 围栏），出错由调用方决定是抛还是记诊断。 */
function parseFrontmatter(text: string): Record<string, unknown> {
  return parseYamlMap(text.split(/\r?\n/), 0, -1).value;
}

/**
 * 手写的 YAML 子集解析器：只认缩进映射、`|`/`>` 块标量与行内标量/数组，
 * 不引第三方 YAML 依赖（技能文件格式受控，够用即可）。
 * 缩进不大于父级的行属于上一层，遇到就停；空行与 `#` 开头行跳过；没有冒号的行忽略。
 */
function parseYamlMap(
  lines: string[],
  start: number,
  parentIndent: number,
): { value: Record<string, unknown>; next: number } {
  const out: Record<string, unknown> = {};
  let i = start;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) {
      i++;
      continue;
    }
    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    if (indent <= parentIndent) break;
    const line = rawLine.trim();
    const colon = line.indexOf(":");
    if (colon === -1) {
      i++;
      continue;
    }
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();

    if (value === "|" || value === ">") {
      const block = parseBlockScalar(lines, i + 1, indent, value);
      out[key] = block.value;
      i = block.next;
      continue;
    }

    if (!value) {
      const child = parseYamlMap(lines, i + 1, indent);
      out[key] = child.value;
      i = child.next;
      continue;
    }

    out[key] = parseScalar(value);
    i++;
  }

  return { value: out, next: i };
}

/**
 * 解析 `|`（保留换行）与 `>`（折叠成一行）块标量；两者结果都以换行结尾，与 YAML 一致。
 * 块内容到「缩进不大于父级的第一个非空行」为止，首行非空行的缩进作为内容基准缩进，
 * 之后逐行按它切片，因此块内可以写相对缩进。
 */
function parseBlockScalar(
  lines: string[],
  start: number,
  parentIndent: number,
  style: "|" | ">",
): { value: string; next: number } {
  const blockLines: string[] = [];
  let i = start;
  let contentIndent: number | null = null;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const indent = rawLine.match(/^ */)?.[0].length ?? 0;
    if (rawLine.trim() && indent <= parentIndent) break;
    if (rawLine.trim() && contentIndent === null) contentIndent = indent;
    blockLines.push(rawLine.slice(contentIndent ?? parentIndent + 1));
    i++;
  }

  if (style === ">") {
    return { value: `${blockLines.map((line) => line.trim()).join(" ")}\n`, next: i };
  }
  return { value: `${blockLines.join("\n")}\n`, next: i };
}

/**
 * 行内标量：`true`/`false` 转布尔，`[...]` 转数组，成对引号去掉引号，
 * 其余原样当字符串——数字不会转成 number（字段类型由 zod schema 决定）。
 */
function parseScalar(value: string): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value.startsWith("[") && value.endsWith("]")) return parseFlowArray(value);
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * 解析 `[a, b, "c, d"]` 形式；引号内的逗号不当分隔符，引号本身不进结果，
 * 空项被丢掉。只认单层，不支持嵌套数组。
 */
function parseFlowArray(value: string): string[] {
  const inner = value.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (ch === "," && !quote) {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  items.push(current.trim());
  return items.filter(Boolean);
}

/**
 * 归一化工具列表。三种写法都接受：数组、逗号分隔字符串、空白分隔字符串。
 * 空白分隔时按 `name(args)` 或单个非空白 token 切分。带签名的条目（`tool(...)`）会原样留下，
 * 而契约校验按整名比对，因此匹配不到工具、报 `unknown_allowed_tool`。
 * 未声明返回 `undefined`，与空数组区分——`allowed-tools` 缺失才是契约错误。
 */
function normalizeToolList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  if (value.includes(",")) return normalizeCommaList(value);
  const tools = value.match(/[A-Za-z0-9_-]+\([^)]*\)|[^\s,]+/g) ?? [];
  return tools.map((tool) => tool.trim()).filter(Boolean);
}

/** 归一化空白分隔的列表（`roles`、`stages`、`arguments` 用）。 */
function normalizePlainList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  return value
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 归一化逗号分隔的列表（`paths`，以及逗号写法的工具列表）。 */
function normalizeCommaList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 判定执行模式，按优先级取第一个命中的来源：`metadata["markartland.execution"]`（扁平写法）
 * → `metadata.markartland.execution`（嵌套写法）→ `context: fork` 视为隔离执行 →
 * 顶层 `execution` → 默认 `inject`。metadata 里的两种写法都优先于顶层字段。
 */
function executionMode(
  legacyExecution: "inject" | "subagent" | undefined,
  metadata: Record<string, unknown>,
  context?: string,
): "inject" | "subagent" {
  const flat = metadata["markartland.execution"];
  if (flat === "inject" || flat === "subagent") return flat;

  const nested = metadata.markartland;
  if (isRecord(nested) && (nested.execution === "inject" || nested.execution === "subagent")) {
    return nested.execution;
  }

  if (context === "fork") return "subagent";

  return legacyExecution ?? "inject";
}

/** 拼模型索引条目里的描述：`description` 与 `when_to_use` 各占一行。 */
function skillCatalogDescription(skill: LoadedSkill): string {
  return [skill.description, skill.whenToUse].filter(Boolean).join("\n");
}

/**
 * 扫技能包里的三类随包资源目录。只有这三类目录会被列出来，
 * `readResource` 也只认这里的相对路径。
 */
function discoverResources(rootDir: string): SkillResources {
  return {
    scripts: listResourceFiles(rootDir, "scripts"),
    references: listResourceFiles(rootDir, "references"),
    assets: listResourceFiles(rootDir, "assets"),
  };
}

/**
 * 列出技能包自有的全部文件（相对技能目录、`/` 分隔、已排序），不含 SKILL.md。
 * 遇到子技能目录就停（那属于子技能自己的包），所以父包清单不会混进子包资源。
 * 供宿主上传技能包到 provider 时枚举文件用。
 */
function discoverPackageFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const files: string[] = [];
  collectPackageFiles(rootDir, rootDir, files);
  return files.sort();
}

/** 递归收集包内文件；除根目录外，任何含 SKILL.md 的目录都不再往下走。 */
function collectPackageFiles(rootDir: string, dir: string, out: string[]): void {
  if (dir !== rootDir && existsSync(join(dir, "SKILL.md"))) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (shouldSkipDiscoveryDir(entry.name)) continue;
      collectPackageFiles(rootDir, join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
    const rel = relative(rootDir, path).replace(/\\/g, "/");
    if (rel === "SKILL.md") continue;
    out.push(rel);
  }
}

/** 列出某一类随包资源目录下的文件；目录不存在返回空数组（不是错误）。 */
function listResourceFiles(
  rootDir: string,
  dirName: "scripts" | "references" | "assets",
): string[] {
  const dir = join(rootDir, dirName);
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  collectFiles(rootDir, dir, files);
  return files.sort();
}

/**
 * 递归收集目录下的文件路径（相对技能根目录）。`statSync` 兜底覆盖 Dirent 判不出类型的条目
 * （例如符号链接）；断链会在这里抛错，因此只在已确认存在的目录上调用。
 */
function collectFiles(rootDir: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, path, out);
    } else if (entry.isFile() || statSync(path).isFile()) {
      out.push(relative(rootDir, path).replace(/\\/g, "/"));
    }
  }
}

/** 判断是不是普通对象（非 null、非数组），用于探 `metadata.markartland` 的嵌套形状。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 归一化资源相对路径，返回 `null` 表示拒绝：绝对路径、空串、`.` 以及任何含 `..` 的路径。
 * 这是 `readResource` 的路径穿越防线——只有技能包内的相对路径能通过。
 */
function normalizeResourcePath(path: string): string | null {
  if (!path || isAbsolute(path)) return null;
  const normalized = normalize(path).replace(/\\/g, "/");
  if (normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
    return null;
  }
  return normalized;
}

/**
 * 判断 `filePath` 是否在 `rootDir` 内（相等不算，故传进来的应是文件）。
 * 用 `relative` 而不是字符串前缀比较，避免 `/skills/a` 误配 `/skills/ab`。
 */
function isInside(rootDir: string, filePath: string): boolean {
  const rel = relative(resolve(rootDir), filePath);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 随应用发布的内置技能库目录。 */
export function builtinLibraryDir(): string {
  // 直接用 fileURLToPath(import.meta.url)，不用 `new URL(...)`：把 import.meta.url
  // 内联成源文件 URL 的打包器仍能据此解析到磁盘上的 library 目录。
  return join(dirname(fileURLToPath(import.meta.url)), "..", "library");
}
