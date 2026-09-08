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
 * File-based skills. Each skill is a directory containing SKILL.md:
 *
 *   ---
 *   name: story-skeleton
 *   description: Build the story skeleton from the chapter event table
 *   execution: inject
 *   ---
 *   ...markdown instructions...
 *
 * Skills are user-viewable, editable, enable/disable-able, and versioned by
 * content hash. They are never baked into the core tool schema — the agent
 * reaches them only through invoke_skill.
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

const FrontmatterSchema = z.object({
  name: SkillNameSchema,
  description: z.string().min(1).max(1024),
  license: z.string().min(1).optional(),
  compatibility: z.string().min(1).max(500).optional(),
  metadata: z.record(z.unknown()).default({}),
  markartland: MarkArtLandSkillSchema,
  "allowed-tools": StringListSchema.optional(),
  "required-tools": StringListSchema.optional(),
  "disallowed-tools": StringListSchema.optional(),
  when_to_use: z.string().min(1).optional(),
  "argument-hint": z.string().min(1).optional(),
  arguments: StringListSchema.optional(),
  "user-invocable": z.boolean().default(true),
  context: z.string().min(1).optional(),
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  paths: StringListSchema.optional(),
  shell: z.enum(["bash", "powershell"]).optional(),
  hooks: z.unknown().optional(),
  "disable-model-invocation": z.boolean().default(false),
  execution: z.enum(["inject", "subagent"]).optional(),
  completion: z.enum(["model_response", "tool_commit"]).optional(),
  enabled: z.boolean().default(true),
});

const LenientFrontmatterSchema = FrontmatterSchema.extend({
  name: z.string().min(1),
  description: z.string().min(1),
  compatibility: z.string().min(1).optional(),
});

export interface LoadedSkill extends Skill {
  path: string;
  md5: string;
  rootDir: string;
  resources: SkillResources;
  files: string[];
  relativePath: string;
  packagePath?: string;
  isOverview: boolean;
  hasChildSkills: boolean;
}

export interface SkillDiagnostic {
  path: string;
  severity: "warning" | "error";
  code: string;
  message: string;
  skillName?: string;
}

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

export class FileSkillSource implements SkillSource {
  private skills = new Map<string, LoadedSkill>();
  private loadDiagnostics: SkillDiagnostic[] = [];
  private invalidContracts = new Set<string>();
  private toolCatalog?: ToolCatalogEntry[];
  /** runtime enable/disable overrides (persisted by the host app) */
  private overrides = new Map<string, boolean>();

  constructor(
    private readonly roots: string[],
    options: { toolCatalog?: ToolCatalogEntry[] } = {},
  ) {
    this.toolCatalog = options.toolCatalog;
    this.reload();
  }

  setToolCatalog(toolCatalog: ToolCatalogEntry[] | undefined): void {
    this.toolCatalog = toolCatalog;
    this.reload();
  }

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

  diagnostics(): SkillDiagnostic[] {
    return [...this.loadDiagnostics];
  }

  setEnabled(name: string, enabled: boolean): void {
    this.overrides.set(name, enabled);
  }

  find(name: string): LoadedSkill | undefined {
    const skill = this.skills.get(name);
    if (!skill) return undefined;
    const enabled = !this.invalidContracts.has(name) && (this.overrides.get(name) ?? skill.enabled);
    return { ...skill, enabled };
  }

  all(): LoadedSkill[] {
    return [...this.skills.values()].map((s) => ({
      ...s,
      enabled: this.overrides.get(s.name) ?? s.enabled,
    }));
  }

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

interface SkillFileCandidate {
  file: string;
  discoveryRoot: string;
  relativePath: string;
  packagePath?: string;
  hasChildSkills: boolean;
}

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
    // `source-only` is a repository marker rather than YAML metadata.  It
    // remains loadable for source inspection and migration tests, but must
    // never enter the model-facing index even when the source tree is used
    // directly during development.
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

function productionV1Marker(raw: string): "keep" | "source-only" | undefined {
  const marker = raw.match(/^# production_v1:\s*(keep|source-only)\s*$/m)?.[1];
  return marker === "keep" || marker === "source-only" ? marker : undefined;
}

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

function findSkillFiles(root: string): SkillFileCandidate[] {
  const files: SkillFileCandidate[] = [];
  collectSkillFiles(root, root, undefined, files);
  return files;
}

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

function shouldSkipDiscoveryDir(name: string): boolean {
  return name === "node_modules" || name === ".git" || name === "dist" || name === ".next";
}

function candidateFromPath(path: string): SkillFileCandidate {
  const rootDir = dirname(path);
  return {
    file: path,
    discoveryRoot: rootDir,
    relativePath: basename(rootDir),
    hasChildSkills: false,
  };
}

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function parseFrontmatter(text: string): Record<string, unknown> {
  return parseYamlMap(text.split(/\r?\n/), 0, -1).value;
}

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

function normalizeToolList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  if (value.includes(",")) return normalizeCommaList(value);
  const tools = value.match(/[A-Za-z0-9_-]+\([^)]*\)|[^\s,]+/g) ?? [];
  return tools.map((tool) => tool.trim()).filter(Boolean);
}

function normalizePlainList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  return value
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCommaList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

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

function skillCatalogDescription(skill: LoadedSkill): string {
  return [skill.description, skill.whenToUse].filter(Boolean).join("\n");
}

function discoverResources(rootDir: string): SkillResources {
  return {
    scripts: listResourceFiles(rootDir, "scripts"),
    references: listResourceFiles(rootDir, "references"),
    assets: listResourceFiles(rootDir, "assets"),
  };
}

function discoverPackageFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const files: string[] = [];
  collectPackageFiles(rootDir, rootDir, files);
  return files.sort();
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeResourcePath(path: string): string | null {
  if (!path || isAbsolute(path)) return null;
  const normalized = normalize(path).replace(/\\/g, "/");
  if (normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
    return null;
  }
  return normalized;
}

function isInside(rootDir: string, filePath: string): boolean {
  const rel = relative(resolve(rootDir), filePath);
  return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Default library shipped with the app (packages/skills/library). */
export function builtinLibraryDir(): string {
  // Plain fileURLToPath(import.meta.url) — NOT `new URL(...)` — so bundlers
  // that inline import.meta.url as the source file URL still resolve the
  // on-disk library directory correctly.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "library");
}
