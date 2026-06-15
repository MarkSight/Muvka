import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { dataRoot, normalizeStoredRef, skillRegistry } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { FileSkillSource, type LoadedSkill, builtinLibraryDir } from "@markartland/skills";
import { eq } from "drizzle-orm";
import { serverContext } from "./context";

/**
 * System-level skill management. Skills live as SKILL.md files: the builtin
 * library ships with the app; user skills live in <DataRoot>/skills and SHADOW
 * builtin skills with the same name (the user dir is loaded last). Enabled/
 * disabled state persists in the skill_registry table.
 */

const globalRef = globalThis as unknown as { __malSkills?: FileSkillSource };

export function userSkillsDir(): string {
  return join(dataRoot(), "skills");
}

function storedSkillPath(path: string | undefined): string {
  if (!path) return "";
  const normalized = normalizeStoredRef(path) ?? "";
  return isAbsolute(normalized) ? "" : normalized;
}

export function skillSource(): FileSkillSource {
  if (!globalRef.__malSkills) {
    globalRef.__malSkills = new FileSkillSource([builtinLibraryDir(), userSkillsDir()]);
    applyPersistedEnablement(globalRef.__malSkills);
  }
  return globalRef.__malSkills;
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
  const userDir = userSkillsDir();
  return source.all().map((skill) => ({ ...skill, builtin: !skill.path.startsWith(userDir) }));
}

/** Write (create or shadow-edit) a skill into the user skills dir. */
export function writeSkill(name: string, raw: string): void {
  const dir = join(userSkillsDir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), raw, "utf8");
  skillSource().reload();
  applyPersistedEnablement(skillSource());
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
