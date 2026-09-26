/**
 * 技能包（SKILL.md）的系统级管理：发现、启停、编辑与随包资源读写。
 *
 * 数据通道：技能目录（内置库、`<DataRoot>/skills`、项目的 `.agents/skills` 与 `.claude/skills`）
 * 与 `skill_registry` 表 → 本模块 → 管理 UI、Agent 工具与提示词注入。
 * 不变量：
 *   1. 目录按「内置 → 用户 → 项目」的顺序传给 `FileSkillSource`，后者同名覆盖前者，因此项目技能
 *      盖过用户技能、用户技能盖过内置；`skillDiscoveryRoots` 的顺序不能改。
 *   2. 启停状态只存在于 `skill_registry` 表与内存覆盖里，不写回 SKILL.md。
 *   3. 技能名与资源路径都要过校验（slug 名单、资源目录白名单），绝对路径与 `..` 一律拒绝。
 * 性能/时序：`FileSkillSource` 建一次就缓存，缓存放 `globalThis` 上并按发现根列表的 key 复用——
 * 开发期模块重载后仍能命中，避免每次请求重扫全库。
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { type SkillSource, buildAgentToolRegistry } from "@markartland/agent";
import { dataRoot, normalizeStoredRef, skillRegistry } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import {
  FileSkillSource,
  type LoadedSkill,
  type SkillDiagnostic,
  builtinLibraryDir,
  parseSkillFile,
} from "@markartland/skills";
import { eq } from "drizzle-orm";
import { serverContext } from "./context";
import { resolveSkillRoute as resolveSkillRouteInternal } from "./skillRouting/resolver";

/** 跨模块重载保留的缓存：`globalThis` 上的技能源与它对应的发现根 key。 */
const globalRef = globalThis as unknown as {
  __malSkills?: FileSkillSource;
  __malSkillRootsKey?: string;
};
/** 技能名规则：小写字母数字加连字符的 slug，同时用于防目录穿越。 */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** 技能包内允许随包分发的资源目录；`validatedResourceParts` 只放行这三个。 */
const SKILL_RESOURCE_DIRS = new Set(["scripts", "references", "assets"]);
/** SKILL.md 上限 512 KiB；超出时 `writeSkill` 抛 `skill_too_large`，不写盘。 */
export const SKILL_MD_MAX_BYTES = 512 * 1024;
/** 单个随包资源上限 5 MiB；超出时 `writeSkillResource` 抛 `skill_resource_too_large`。 */
export const SKILL_RESOURCE_MAX_BYTES = 5 * 1024 * 1024;

/** 一份随包资源的条目；界面按 kind 分组展示。 */
export type SkillResourceEntry = {
  /** 资源所属目录，取值只有这三个。 */
  kind: "scripts" | "references" | "assets";
  /** 相对技能目录的路径，固定用 `/` 分隔（Windows 上也一样）。 */
  path: string;
  /** 文件字节数。 */
  size: number;
};

/** 技能管理界面的树节点；`id` 与 `path` 都是相对路径，用于定位与展开。 */
export type SkillTreeNode = {
  id: string;
  label: string;
  /** `overview` 是技能总览包（不喂给模型索引），`skill` 是普通技能，其余是目录与文件。 */
  type: "directory" | "overview" | "skill" | "file";
  path: string;
  /** 技能节点才有：SKILL.md 里的技能名。 */
  skillName?: string;
  description?: string;
  /** 技能节点才有：当前是否启用（宿主的表覆盖优先于文件声明）。 */
  enabled?: boolean;
  /** 技能节点才有：是否来自内置库目录。 */
  builtin?: boolean;
  children: SkillTreeNode[];
};

/** {@link buildSkillTree} 的输入：已加载技能 + 可选的界面归属信息。 */
type SkillTreeInput = LoadedSkill & {
  builtin?: boolean;
  /** 技能包内的相对文件路径列表，用于生成文件节点。 */
  files?: string[];
  /** 技能包相对其发现根的路径；缺省时用技能名当路径。 */
  relativePath?: string;
  packagePath?: string;
  /** 总览包（如 `art-skills`）不参与模型索引，在树里单独标 `overview`。 */
  isOverview?: boolean;
  hasChildSkills?: boolean;
};

/** 用户技能的落盘目录：`<DataRoot>/skills`（Data Root 由 `@markartland/db` 的 `dataRoot` 决定）。 */
export function userSkillsDir(): string {
  return join(dataRoot(), "skills");
}

/**
 * 项目内随仓库分发的技能目录：`.agents/skills` 与 `.claude/skills`。
 *
 * 两个目录都进发现列表，同名技能以后扫的 `.claude/skills` 为准。
 */
export function projectSkillDirs(projectRoot = process.cwd()): string[] {
  return [join(projectRoot, ".agents", "skills"), join(projectRoot, ".claude", "skills")];
}

/**
 * 全部技能发现根，顺序即覆盖优先级：内置库 → 用户目录 → 项目目录，后者同名盖前者。
 *
 * 顺序是契约（见文件头不变量 1），调用方不得重排；返回值同时充当技能源缓存的 key。
 */
export function skillDiscoveryRoots(projectRoot = process.cwd()): string[] {
  return [builtinLibraryDir(), userSkillsDir(), ...projectSkillDirs(projectRoot)];
}

/**
 * 把技能路径归一成入库形态：Data Root 内的绝对路径转成相对引用，远端引用保留，
 * 归一后仍是绝对路径的存空串——不让本机绝对路径进数据库或审计输出。
 * `skill_registry.path` 只作展示线索，不用来回读技能。
 */
function storedSkillPath(path: string | undefined): string {
  if (!path) return "";
  const normalized = normalizeStoredRef(path) ?? "";
  return isAbsolute(normalized) ? "" : normalized;
}

/**
 * 按场景的技能白名单包一层技能源：空名单直接返回原对象本身（恒等，不是副本），
 * 好让默认场景那份冻结提示词（由 `index()` 生成）逐字节不变、前缀缓存不受影响。
 * 非空名单把 `find`/`index`/`readResource` 限制在白名单内；名单里已不存在的技能名
 * 匹配不到任何东西，不报错。
 */
export function scopedSkillSource(source: SkillSource, allowedNames: string[]): SkillSource {
  if (allowedNames.length === 0) return source;
  const allowed = new Set(allowedNames);
  return {
    find: (name) => (allowed.has(name) ? source.find(name) : undefined),
    index: () => source.index().filter((entry) => allowed.has(entry.name)),
    readResource: source.readResource
      ? (name, path) =>
          allowed.has(name)
            ? // biome-ignore lint/style/noNonNullAssertion: guarded by the outer ternary
              source.readResource!(name, path)
            : Promise.resolve(undefined)
      : undefined,
  };
}

/**
 * 取进程内缓存的技能源；发现根列表变化（如 Data Root 切换）时重建并重新套用启停覆盖。
 *
 * 纯缓存读取，不重扫磁盘——要拿最新内容由调用方显式 `reload()`；缓存挂在 `globalThis` 上，
 * 是为了在开发期模块热重载后仍然复用同一份目录索引。
 */
export function skillSource(): FileSkillSource {
  const roots = skillDiscoveryRoots();
  const rootsKey = roots.join("\0");
  if (!globalRef.__malSkills || globalRef.__malSkillRootsKey !== rootsKey) {
    globalRef.__malSkills = createValidatedSkillSource(roots);
    globalRef.__malSkillRootsKey = rootsKey;
    applyPersistedEnablement(globalRef.__malSkills);
  }
  return globalRef.__malSkills;
}

/**
 * 建一个带工具目录的技能源：工具目录要先由 registry 建好才能回填，
 * 所以先建空目录的源、再 `setToolCatalog` 触发一次整体重载，之后工具契约校验才生效。
 */
function createValidatedSkillSource(roots: string[]): FileSkillSource {
  const source = new FileSkillSource(roots);
  source.setToolCatalog(buildAgentToolRegistry(source).catalog());
  return source;
}

/**
 * 把 `skill_registry` 表的启停状态推进给定技能源的内存覆盖里；只影响该实例，不写回文件。
 */
function applyPersistedEnablement(source: FileSkillSource): void {
  const { db } = serverContext();
  for (const row of db.select().from(skillRegistry).all()) {
    source.setEnabled(row.name, row.enabled);
  }
}

/**
 * 列全部技能供管理界面用，附带 `builtin` 标记（按路径是否在内置库目录下判断）。
 *
 * 先 `reload()` 从磁盘重扫，再按 `skill_registry` 的当前状态覆盖一次内存里的启停值。
 * `enabled` 取表覆盖或文件声明，不含工具契约否决；「模型能不能调用」要看 `FileSkillSource.index()`。
 */
export function listSkills(): (LoadedSkill & { builtin: boolean })[] {
  const source = skillSource();
  source.reload();
  applyPersistedEnablement(source);
  const builtinDir = builtinLibraryDir();
  return source.all().map((skill) => ({ ...skill, builtin: skill.path.startsWith(builtinDir) }));
}

/**
 * 把技能列表拼成管理界面的树：路径中间段自动补目录节点，节点按 id 去重。
 *
 * 技能按路径字典序处理，先建目录再挂技能与文件；同一 id 重复出现时复用已有节点
 * （同名技能被覆盖后只保留一份）。返回根节点数组，排序规则见 {@link sortTree}。
 */
export function buildSkillTree(skills: SkillTreeInput[]): SkillTreeNode[] {
  const roots: SkillTreeNode[] = [];
  const nodes = new Map<string, SkillTreeNode>();

  /** 按 id 取或建节点，并按 id 前缀挂到父节点；返回已存在的同一个节点。 */
  function attachNode(id: string, label: string, type: SkillTreeNode["type"]): SkillTreeNode {
    const existing = nodes.get(id);
    if (existing) return existing;
    const parentId = id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "";
    const parent = parentId ? nodes.get(parentId) : undefined;
    const node: SkillTreeNode = { id, label, type, path: id, children: [] };
    nodes.set(id, node);
    if (parent) parent.children.push(node);
    else roots.push(node);
    return node;
  }

  const ordered = [...skills].sort((a, b) => skillTreePath(a).localeCompare(skillTreePath(b)));
  for (const skill of ordered) {
    const parts = skillTreePath(skill).split("/").filter(Boolean);
    let current = "";
    for (let i = 0; i < parts.length - 1; i++) {
      current = current ? `${current}/${parts[i]}` : (parts[i] ?? "");
      attachNode(current, parts[i] ?? current, "directory");
    }

    const id = parts.join("/") || skill.name;
    const isOverview = !!skill.isOverview;
    const node = attachNode(id, parts.at(-1) ?? skill.name, isOverview ? "overview" : "skill");
    node.type = isOverview ? "overview" : "skill";
    node.skillName = skill.name;
    node.description = skill.description;
    node.enabled = skill.enabled;
    node.builtin = skill.builtin;

    for (const file of skill.files ?? []) {
      attachFileNode(node, file);
    }
  }

  sortTree(roots);
  return roots;
}

/** 技能在树里的路径：优先用相对发现根的路径，缺省退回技能名。 */
function skillTreePath(skill: SkillTreeInput): string {
  return skill.relativePath ?? skill.name;
}

/**
 * 把技能包内的一层文件路径挂成子节点，中间目录按需创建；已存在的 id 复用，不重复挂。
 */
function attachFileNode(parent: SkillTreeNode, filePath: string): void {
  const parts = filePath.split("/").filter(Boolean);
  let currentParent = parent;
  let currentId = parent.id;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    currentId = `${currentId}/${part}`;
    const isFile = i === parts.length - 1;
    let node = currentParent.children.find((child) => child.id === currentId);
    if (!node) {
      node = {
        id: currentId,
        label: part,
        type: isFile ? "file" : "directory",
        path: currentId,
        children: [],
      };
      currentParent.children.push(node);
    }
    currentParent = node;
  }
}

/**
 * 递归排序树：按类型排序（总览包 → 技能 → 目录 → 文件），同级按 label 的本地化比较。
 *
 * 界面按此顺序渲染，所以不能改成按路径排序——总览包与技能排在目录之前才符合阅读习惯。
 */
function sortTree(nodes: SkillTreeNode[]): void {
  nodes.sort((a, b) => {
    const typeRank = { overview: 0, skill: 1, directory: 2, file: 3 } as const;
    return typeRank[a.type] - typeRank[b.type] || a.label.localeCompare(b.label);
  });
  for (const node of nodes) sortTree(node.children);
}

/**
 * 拿一份全新的技能源扫盘，返回加载与工具契约诊断。
 *
 * 刻意绕开 {@link skillSource} 的缓存实例：诊断要反映此刻磁盘状态，看诊断这件事也不该改动
 * 缓存源的加载状态。
 */
export function listSkillDiagnostics(): SkillDiagnostic[] {
  const source = createValidatedSkillSource(skillDiscoveryRoots());
  return source.diagnostics();
}

/**
 * 在用户目录写（新建或影子覆盖）一份 SKILL.md。
 *
 * 前置校验：名字必须是 slug、内容不超过 `SKILL_MD_MAX_BYTES`、frontmatter 能被 `parseSkillFile`
 * 解析——三关任一不过都抛错且不落盘。写入用临时文件加重命名，之后 `reload()` 重扫磁盘并按
 * `skill_registry` 的当前状态覆盖一次内存启停值。不修改内置库文件。
 */
export function writeSkill(name: string, raw: string): void {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  if (Buffer.byteLength(raw, "utf8") > SKILL_MD_MAX_BYTES) throw new Error("skill_too_large");
  const dir = join(userSkillsDir(), name);
  parseSkillFile(raw, join(dir, "SKILL.md"));
  atomicWriteText(join(dir, "SKILL.md"), raw);
  skillSource().reload();
  applyPersistedEnablement(skillSource());
}

/**
 * 写一份随包资源到用户目录，返回写盘后的绝对路径。
 *
 * 写之前先确保用户目录里有一份该技能的影子副本（见 {@link ensureUserSkillShadow}），
 * 否则新建的资源会挂在一个只存在于内置库的技能上、下次扫描时不被认识；
 * 超过 `SKILL_RESOURCE_MAX_BYTES` 抛 `skill_resource_too_large`，路径非法由
 * `validatedResourceParts` 抛错。写完重载缓存。
 */
export function writeSkillResource(name: string, resourcePath: string, content: string): string {
  if (Buffer.byteLength(content, "utf8") > SKILL_RESOURCE_MAX_BYTES) {
    throw new Error("skill_resource_too_large");
  }
  ensureUserSkillShadow(name);
  const path = userSkillResourceFilePath(name, resourcePath);
  atomicWriteText(path, content);
  globalRef.__malSkills?.reload();
  return path;
}

/**
 * 列出技能包内 `scripts`/`references`/`assets` 三个目录下的全部文件，按路径排序。
 *
 * 只扫已解析出的技能目录（内置或用户目录，取决于技能当前从哪来）；名字非法时抛错，找不到技能目录
 * 时按空列表处理。
 */
export function listSkillResources(name: string): SkillResourceEntry[] {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const skillDir = skillRootDirForName(name);
  const resources: SkillResourceEntry[] = [];
  for (const kind of SKILL_RESOURCE_DIRS) {
    const root = join(skillDir, kind);
    if (!existsSync(root)) continue;
    collectResourceEntries(root, kind as SkillResourceEntry["kind"], kind, resources);
  }
  return resources.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 读技能包内一份资源的内容；文件不存在或不是普通文件时返回 `null`，不抛错。
 *
 * 路径先过 {@link validatedResourceParts} 的白名单与穿越校验，所以这里不会读到技能目录之外。
 */
export function readSkillResource(name: string, resourcePath: string): string | null {
  const path = skillResourceFilePath(name, resourcePath);
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  return readFileSync(path, "utf8");
}

/**
 * 删除用户目录里的一份随包资源；文件不存在时返回 `false`。
 *
 * 只删用户目录下的副本：内置库里的同名资源不受影响（内置文件是发行内容，不接受运行时改写）。
 */
export function deleteSkillResource(name: string, resourcePath: string): boolean {
  const path = userSkillResourceFilePath(name, resourcePath);
  if (!existsSync(path) || !statSync(path).isFile()) return false;
  rmSync(path);
  globalRef.__malSkills?.reload();
  return true;
}

/**
 * 递归收集目录下的文件条目，`prefix` 是相对技能目录的前缀；只收普通文件，忽略符号链接等。
 *
 * 汇报的路径统一用 `/` 分隔，免得同一份技能在 Windows 与 Posix 上生成不同的 path。
 */
function collectResourceEntries(
  dir: string,
  kind: SkillResourceEntry["kind"],
  prefix: string,
  resources: SkillResourceEntry[],
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    const resourcePath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectResourceEntries(absolute, kind, resourcePath, resources);
      continue;
    }
    if (!entry.isFile()) continue;
    resources.push({ kind, path: resourcePath.replace(/\\/g, "/"), size: statSync(absolute).size });
  }
}

/** 读路径：技能当前解析到的根目录（内置或用户目录）下拼接后的绝对路径。 */
function skillResourceFilePath(name: string, resourcePath: string): string {
  return join(skillRootDirForName(name), ...validatedResourceParts(name, resourcePath));
}

/** 写/删路径：固定用户目录下的副本，供影子编辑用。 */
function userSkillResourceFilePath(name: string, resourcePath: string): string {
  return join(userSkillsDir(), name, ...validatedResourceParts(name, resourcePath));
}

/**
 * 校验技能名与资源路径，返回拆好的路径段供 `join` 使用；不合法一律抛错。
 *
 * 这是目录穿越的守卫：段数至少两段（必须落在 `scripts`/`references`/`assets` 之内）、拒绝绝对路径、
 * 拒绝 `..`（规范化后再查一次，`..\\` 与 `./../` 都挡）。调用方靠它保证只动技能目录内的文件。
 */
function validatedResourceParts(name: string, resourcePath: string): string[] {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  if (!resourcePath || isAbsolute(resourcePath)) {
    throw new Error(`Invalid skill resource path: ${resourcePath}`);
  }

  const normalized = normalize(resourcePath).replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (
    parts.length < 2 ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    !SKILL_RESOURCE_DIRS.has(parts[0] ?? "")
  ) {
    throw new Error(`Invalid skill resource path: ${resourcePath}`);
  }

  return parts;
}

/**
 * 确保用户目录里有一份该技能的副本，之后对资源的修改才落在用户目录而不碰内置文件。
 *
 * 已有 `SKILL.md` 就当作影子已存在，不动它（用户的改动优先，不做合并）。复制源直接用缓存里的
 * 技能源，避免为一次资源写入重建整个技能目录索引。技能在任何发现根里都找不到时不复制——
 * 此时资源会落进一个还没有 SKILL.md 的目录，扫描时不算技能。
 */
function ensureUserSkillShadow(name: string): void {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const userDir = join(userSkillsDir(), name);
  if (existsSync(join(userDir, "SKILL.md"))) return;
  // 用当前缓存的技能源，而不是为每次资源写入重建带工具契约校验的整套目录。
  const source = skillSource().find(name);
  if (source && source.rootDir !== userDir) {
    mkdirSync(dirname(userDir), { recursive: true });
    cpSync(source.rootDir, userDir, { recursive: true, errorOnExist: false });
  }
}

/**
 * 原子写文本：先写同目录临时文件（权限 0600），再重命名覆盖目标；任何一步失败都清掉临时文件。
 *
 * 重命名在同一目录内是原子的，读者不会读到半个文件；0600 避免技能内容被同机其他用户读取。
 */
function atomicWriteText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${newId("tmp")}`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

/**
 * 技能当前解析到的根目录；技能还不存在于任何发现根时，返回它在用户目录下的预期位置。
 *
 * 内置技能读到的就是内置目录，因此对内置技能的读操作不会创建用户副本——只有写操作才影子化。
 */
function skillRootDirForName(name: string): string {
  const source = skillSource();
  return source.find(name)?.rootDir ?? join(userSkillsDir(), name);
}

/**
 * 用技能路由矩阵解析某次生产要用的技能名与小节 key；没有匹配返回 `null`。
 *
 * 矩阵主要消费 `workflow_skill` 槽位，其余槽位（style_pack、genre_pack、general_technique）
 * 由提示词注入链使用，不走生产路由。
 * 失败语义：解析抛错也只回 `null`（生产路由缺技能不是错误，界面与注入链另有兜底）；
 * 可用性只看 `enabled`，不算工具契约否决。
 */
export function productionSkillRoute(context: {
  slot?: import("@markartland/shared").SkillRouteSlot;
  projectType?: string | null;
  targetKind?: string | null;
  artStyle?: string | null;
  genre?: string | null;
}): Promise<{ skillName: string; sectionKey: string | null } | null> {
  const { db } = serverContext();
  const source = skillSource();
  const skills = {
    find: (name: string) => {
      const skill = source.find(name);
      return skill ? { name: skill.name, enabled: skill.enabled } : undefined;
    },
  };
  const slot = context.slot ?? "workflow_skill";
  try {
    const resolved = resolveSkillRouteInternal(db, { slot, context }, skills);
    if (!resolved) return Promise.resolve(null);
    return Promise.resolve({ skillName: resolved.skillName, sectionKey: resolved.sectionKey });
  } catch {
    return Promise.resolve(null);
  }
}

/**
 * 写入某技能的启停状态，并同步到内存里的技能源（不写回 SKILL.md）。
 *
 * 表里已有该技能就更新 `enabled`；没有就新插入一行，此时把技能当前的描述、相对路径与 md5
 * 一起快照进库。首次插入后再次启停只改 `enabled` 与 `updatedAt`，不会刷新那份快照。
 */
export function setSkillEnabled(name: string, enabled: boolean): void {
  const { db } = serverContext();
  const existing = db.select().from(skillRegistry).where(eq(skillRegistry.name, name)).get();
  if (existing) {
    db.update(skillRegistry)
      .set({ enabled, updatedAt: now() })
      .where(eq(skillRegistry.id, existing.id))
      .run();
  } else {
    const skill = skillSource().find(name);
    db.insert(skillRegistry)
      .values({
        id: newId("skl"),
        name,
        description: skill?.description ?? "",
        path: storedSkillPath(skill?.path),
        md5: skill?.md5 ?? "",
        enabled,
        version: 1,
        updatedAt: now(),
      })
      .run();
  }
  skillSource().setEnabled(name, enabled);
}
