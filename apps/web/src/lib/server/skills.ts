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

/**
 * System-level skill management. Skills live as SKILL.md files: the builtin
 * library ships with the app; user skills live in <DataRoot>/skills and SHADOW
 * builtin skills with the same name (the user dir is loaded last). Enabled/
 * disabled state persists in the skill_registry table.
 */

const globalRef = globalThis as unknown as {
  __malSkills?: FileSkillSource;
  __malSkillRootsKey?: string;
};
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_RESOURCE_DIRS = new Set(["scripts", "references", "assets"]);
export const SKILL_MD_MAX_BYTES = 512 * 1024;
export const SKILL_RESOURCE_MAX_BYTES = 5 * 1024 * 1024;

export type SkillResourceEntry = {
  kind: "scripts" | "references" | "assets";
  path: string;
  size: number;
};

export type SkillTreeNode = {
  id: string;
  label: string;
  type: "directory" | "overview" | "skill" | "file";
  path: string;
  skillName?: string;
  description?: string;
  enabled?: boolean;
  builtin?: boolean;
  children: SkillTreeNode[];
};

type SkillTreeInput = LoadedSkill & {
  builtin?: boolean;
  files?: string[];
  relativePath?: string;
  packagePath?: string;
  isOverview?: boolean;
  hasChildSkills?: boolean;
};

export function userSkillsDir(): string {
  return join(dataRoot(), "skills");
}

export function projectSkillDirs(projectRoot = process.cwd()): string[] {
  return [join(projectRoot, ".agents", "skills"), join(projectRoot, ".claude", "skills")];
}

export function skillDiscoveryRoots(projectRoot = process.cwd()): string[] {
  return [builtinLibraryDir(), userSkillsDir(), ...projectSkillDirs(projectRoot)];
}

function storedSkillPath(path: string | undefined): string {
  if (!path) return "";
  const normalized = normalizeStoredRef(path) ?? "";
  return isAbsolute(normalized) ? "" : normalized;
}

/**
 * Scenario-scoped view over a skill source. An empty allowlist returns the
 * source object itself — identity, not a copy — so the default scenario's
 * frozen prompt (built from index()) stays byte-for-byte identical and the
 * prefix cache is untouched. A non-empty allowlist restricts find/index/
 * readResource to the listed skills; names that don't exist (skill deleted
 * after the scenario was saved) are simply never matched, they don't error.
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

function createValidatedSkillSource(roots: string[]): FileSkillSource {
  const source = new FileSkillSource(roots);
  source.setToolCatalog(buildAgentToolRegistry(source).catalog());
  return source;
}

function applyPersistedEnablement(source: FileSkillSource): void {
  const { db } = serverContext();
  for (const row of db.select().from(skillRegistry).all()) {
    source.setEnabled(row.name, row.enabled);
  }
}

export function listSkills(): (LoadedSkill & { builtin: boolean })[] {
  const source = skillSource();
  source.reload();
  applyPersistedEnablement(source);
  const builtinDir = builtinLibraryDir();
  return source.all().map((skill) => ({ ...skill, builtin: skill.path.startsWith(builtinDir) }));
}

export function buildSkillTree(skills: SkillTreeInput[]): SkillTreeNode[] {
  const roots: SkillTreeNode[] = [];
  const nodes = new Map<string, SkillTreeNode>();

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

function skillTreePath(skill: SkillTreeInput): string {
  return skill.relativePath ?? skill.name;
}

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

function sortTree(nodes: SkillTreeNode[]): void {
  nodes.sort((a, b) => {
    const typeRank = { overview: 0, skill: 1, directory: 2, file: 3 } as const;
    return typeRank[a.type] - typeRank[b.type] || a.label.localeCompare(b.label);
  });
  for (const node of nodes) sortTree(node.children);
}

export function listSkillDiagnostics(): SkillDiagnostic[] {
  const source = createValidatedSkillSource(skillDiscoveryRoots());
  return source.diagnostics();
}

/** Write (create or shadow-edit) a skill into the user skills dir. */
export function writeSkill(name: string, raw: string): void {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  if (Buffer.byteLength(raw, "utf8") > SKILL_MD_MAX_BYTES) throw new Error("skill_too_large");
  const dir = join(userSkillsDir(), name);
  parseSkillFile(raw, join(dir, "SKILL.md"));
  atomicWriteText(join(dir, "SKILL.md"), raw);
  skillSource().reload();
  applyPersistedEnablement(skillSource());
}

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

export function readSkillResource(name: string, resourcePath: string): string | null {
  const path = skillResourceFilePath(name, resourcePath);
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  return readFileSync(path, "utf8");
}

export function deleteSkillResource(name: string, resourcePath: string): boolean {
  const path = userSkillResourceFilePath(name, resourcePath);
  if (!existsSync(path) || !statSync(path).isFile()) return false;
  rmSync(path);
  globalRef.__malSkills?.reload();
  return true;
}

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

function skillResourceFilePath(name: string, resourcePath: string): string {
  return join(skillRootDirForName(name), ...validatedResourceParts(name, resourcePath));
}

function userSkillResourceFilePath(name: string, resourcePath: string): string {
  return join(userSkillsDir(), name, ...validatedResourceParts(name, resourcePath));
}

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

function ensureUserSkillShadow(name: string): void {
  if (!SKILL_NAME_RE.test(name)) throw new Error(`Invalid skill name: ${name}`);
  const userDir = join(userSkillsDir(), name);
  if (existsSync(join(userDir, "SKILL.md"))) return;
  // Reuse the current source instead of rebuilding the entire validated skill
  // catalog for every resource write. The source is already keyed by the
  // current discovery roots and is reloaded after the write below.
  const source = skillSource().find(name);
  if (source && source.rootDir !== userDir) {
    mkdirSync(dirname(userDir), { recursive: true });
    cpSync(source.rootDir, userDir, { recursive: true, errorOnExist: false });
  }
}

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

function skillRootDirForName(name: string): string {
  const source = skillSource();
  return source.find(name)?.rootDir ?? join(userSkillsDir(), name);
}

/**
 * Resolve the production skill name for a given route context using the skill
 * route matrix. Returns the skill name and section key on match, or null when
 * no route is configured for the given slot/context combination.
 *
 * The route matrix uses the "workflow_skill" slot primarily; other slots
 * (style_pack, genre_pack, general_technique) are consumed by the prompt
 * injection pipeline rather than by direct production routing.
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
