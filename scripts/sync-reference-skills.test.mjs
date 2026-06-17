import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = process.cwd();
const LIBRARY = join(ROOT, "packages", "skills", "library");
const SOURCE = findReferenceSkillsDir();

const NOVEL_SKILLS = [
  "novel-adaptation",
  "novel-story-bible",
  "novel-chapter-outline",
  "novel-chapter-writing",
  "chapter-event-extraction",
];

const TOP_LEVEL_SKILLS = new Map([
  ["script_execution_skeleton.md", "story-skeleton"],
  ["script_execution_adaptation.md", "adaptation-strategy"],
  ["script_execution_script.md", "script-content"],
  ["production_execution_director_plan.md", "director-plan"],
  ["production_execution_storyboard_table.md", "storyboard-table"],
  ["production_execution_storyboard_panel.md", "storyboard-panel"],
  ["production_execution_derive_assets.md", "derive-assets"],
  ["production_execution_generate_assets.md", "generate-assets"],
  ["production_execution_storyboard_gen.md", "storyboard-gen"],
  ["script_agent_decision.md", "agent-script-planning"],
  ["script_agent_supervision.md", "agent-script-supervision"],
  ["production_agent_decision.md", "agent-production-planning"],
  ["production_agent_supervision.md", "agent-production-supervision"],
]);

const PRODUCTION_SKILLS = new Map([
  ["storyboard_prompt_techniques.md", "storyboard-prompt-techniques"],
  ["storyboard_table_techniques.md", "storyboard-table-techniques"],
]);

test("builtin library contains only the structured novel and reference packages", () => {
  const roots = readdirSync(LIBRARY, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(roots, ["novel-skills", "reference-skills"]);

  for (const name of ["novel-skills", "reference-skills"]) {
    const raw = readFileSync(join(LIBRARY, name, "SKILL.md"), "utf8");
    assert.match(raw, new RegExp(`name: ${name}`));
    assert.match(raw, /disable-model-invocation: true/);
  }
});

test("all novel skills are preserved under one package", () => {
  for (const name of NOVEL_SKILLS) {
    const skillPath = join(LIBRARY, "novel-skills", name, "SKILL.md");
    assert.equal(existsSync(skillPath), true, `${name} should exist under novel-skills`);
    assert.match(readFileSync(skillPath, "utf8"), new RegExp(`name: ${name}`));
  }
});

test("every reference source file is imported into the structured skill packages", () => {
  for (const [file, name] of TOP_LEVEL_SKILLS) {
    assertImported(
      join(SOURCE, file),
      join(LIBRARY, "reference-skills", "execution", name, "references", "source", file),
    );
    assertSkill(name, join(LIBRARY, "reference-skills", "execution", name, "SKILL.md"));
  }

  for (const [file, name] of PRODUCTION_SKILLS) {
    assertImported(
      join(SOURCE, "production_skills", file),
      join(
        LIBRARY,
        "reference-skills",
        "production-skills",
        name,
        "references",
        "source",
        file,
      ),
    );
    assertSkill(name, join(LIBRARY, "reference-skills", "production-skills", name, "SKILL.md"));
  }

  for (const entry of sortedDirs(join(SOURCE, "story_skills"))) {
    const name = `genre-${kebab(entry.name)}`;
    assertSkill(name, join(LIBRARY, "reference-skills", "story-skills", name, "SKILL.md"));
    assertTreeImported(entry.path, join(LIBRARY, "reference-skills", "story-skills", name));
  }

  for (const entry of sortedDirs(join(SOURCE, "art_skills"))) {
    const name = `style-${kebab(entry.name)}`;
    assertSkill(name, join(LIBRARY, "reference-skills", "art-skills", name, "SKILL.md"));
    assertTreeImported(entry.path, join(LIBRARY, "reference-skills", "art-skills", name));
  }
});

function assertTreeImported(sourceRoot, skillRoot) {
  for (const file of listFiles(sourceRoot)) {
    const rel = relative(sourceRoot, file);
    const destination = isImageFile(file)
      ? join(skillRoot, "assets", rel)
      : join(skillRoot, "references", "source", rel);
    assertImported(file, destination);
  }
}

function assertImported(source, destination) {
  assert.equal(existsSync(destination), true, `${relative(ROOT, destination)} should exist`);
  if (isImageFile(source)) {
    assert.equal(Buffer.compare(readFileSync(destination), readFileSync(source)), 0);
  } else {
    assert.equal(
      normalizeLineEndings(readFileSync(destination, "utf8")),
      normalizeLineEndings(readFileSync(source, "utf8")),
    );
  }
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, "\n");
}

function findReferenceSkillsDir() {
  for (const entry of sortedDirs(refRoot)) {
    const candidate = join(entry.path, "data", "skills");
    if (existsSync(candidate)) return candidate;
  }
  return join(refRoot, "reference-skills", "data", "skills");
}

function assertSkill(name, skillPath) {
  assert.equal(existsSync(skillPath), true, `${relative(ROOT, skillPath)} should exist`);
  const raw = readFileSync(skillPath, "utf8");
  assert.match(raw, new RegExp(`name: ${name}`));
  assert.match(raw, /MarkArtLand Tool Compatibility/);
}

function sortedDirs(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: join(root, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function listFiles(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort((a, b) => basename(a).localeCompare(basename(b)));
}

function isImageFile(path) {
  return [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(extname(path).toLowerCase());
}

function kebab(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}
