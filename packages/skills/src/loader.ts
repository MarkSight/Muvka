import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Skill, SkillSource } from "@markartland/agent";
import { z } from "zod";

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

const FrontmatterSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  description: z.string().min(1),
  execution: z.enum(["inject", "subagent"]).default("inject"),
  enabled: z.boolean().default(true),
});

export interface LoadedSkill extends Skill {
  path: string;
  md5: string;
}

export function parseSkillFile(raw: string, path: string): LoadedSkill {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error(`Skill file missing frontmatter: ${path}`);
  const [, fmText = "", body = ""] = match;

  const fm: Record<string, unknown> = {};
  for (const line of fmText.split("\n")) {
    const i = line.indexOf(":");
    if (i === -1) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    fm[key] = value === "true" ? true : value === "false" ? false : value;
  }

  const parsed = FrontmatterSchema.parse(fm);
  return {
    ...parsed,
    instructions: body.trim(),
    version: 1,
    path,
    md5: createHash("md5").update(raw).digest("hex"),
  };
}

export class FileSkillSource implements SkillSource {
  private skills = new Map<string, LoadedSkill>();
  /** runtime enable/disable overrides (persisted by the host app) */
  private overrides = new Map<string, boolean>();

  constructor(private readonly roots: string[]) {
    this.reload();
  }

  reload(): void {
    this.skills.clear();
    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = join(root, entry.name, "SKILL.md");
        if (!existsSync(file)) continue;
        try {
          const skill = parseSkillFile(readFileSync(file, "utf8"), file);
          this.skills.set(skill.name, skill);
        } catch {
          // Malformed skill files are skipped, never fatal.
        }
      }
    }
  }

  setEnabled(name: string, enabled: boolean): void {
    this.overrides.set(name, enabled);
  }

  find(name: string): LoadedSkill | undefined {
    const skill = this.skills.get(name);
    if (!skill) return undefined;
    const enabled = this.overrides.get(name) ?? skill.enabled;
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
      .filter((s) => s.enabled)
      .map((s) => ({ name: s.name, description: s.description }));
  }
}

/** Default library shipped with the app (packages/skills/library). */
export function builtinLibraryDir(): string {
  // Plain fileURLToPath(import.meta.url) — NOT `new URL(...)` — so bundlers
  // that inline import.meta.url as the source file URL still resolve the
  // on-disk library directory correctly.
  return join(dirname(fileURLToPath(import.meta.url)), "..", "library");
}
