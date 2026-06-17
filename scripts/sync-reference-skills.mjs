/**
 * Rebuild the builtin skill library from the current MarkArtLand novel skills
 * and a local reference repository.
 *
 * Run from repo root:
 *   node scripts/sync-reference-skills.mjs
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";

const ROOT = process.cwd();
const LIBRARY = join(ROOT, "packages", "skills", "library");
const REFERENCE_SKILLS =
  process.env.MARKARTLAND_REFERENCE_SKILLS_DIR ?? findReferenceSkillsDir();

const NOVEL_SKILL_NAMES = [
  "novel-adaptation",
  "novel-story-bible",
  "novel-chapter-outline",
  "novel-chapter-writing",
  "chapter-event-extraction",
];

const TOOL_MAP = `## MarkArtLand Tool Compatibility

These instructions came from imported reference workspace skills. When a referenced legacy tool appears, use the MarkArtLand core tool that owns the same state:

| Reference call | MarkArtLand tool |
|---|---|
| \`get_planData\` | \`read_project_state\` with \`script_workspace\` or \`production_workspace\` |
| \`get_novel_events(ids)\` | \`read_project_state\` with \`chapter_events\` |
| \`get_novel_text\` | \`read_project_state\` with \`chapters\` |
| \`get_script_content\` | \`read_project_state\` with \`script_workspace\` |
| \`get_flowData\` | \`read_project_state\` with \`storyboards\` |
| \`add_flowData_storyboard\` | \`write_project_state\` with \`storyboards\` |
| \`add_deriveAsset\` | \`write_project_state\` with \`derived_assets\` |
| XML-tagged workspace output | write the matching durable state through \`write_project_state\` |
`;

const TOP_LEVEL_SKILLS = [
  [
    "script_execution_skeleton.md",
    "story-skeleton",
    "Build the story skeleton workspace from chapter events, character bios, act structure, episode split, hooks, and reversals.",
  ],
  [
    "script_execution_adaptation.md",
    "adaptation-strategy",
    "Produce the adaptation strategy workspace: deletion, merging, conflict intensification, pacing, and duration control.",
  ],
  [
    "script_execution_script.md",
    "script-content",
    "Write final shootable comic-drama script content per episode from skeleton and adaptation strategy.",
  ],
  [
    "production_execution_director_plan.md",
    "director-plan",
    "Produce the shooting plan workspace: director execution plan, scene breakdown, and shot strategy.",
  ],
  [
    "production_execution_storyboard_table.md",
    "storyboard-table",
    "Break scenes into shot-level storyboard rows with structured video descriptions.",
  ],
  [
    "production_execution_storyboard_panel.md",
    "storyboard-panel",
    "Write visual prompts for storyboard keyframe images and queue their generation.",
  ],
  [
    "production_execution_derive_assets.md",
    "derive-assets",
    "Create derived asset versions from base assets for visual continuity.",
  ],
  [
    "production_execution_generate_assets.md",
    "generate-assets",
    "Queue batch image generation for extracted assets with style-consistent prompts.",
  ],
  [
    "production_execution_storyboard_gen.md",
    "storyboard-gen",
    "Generate storyboard rows from the shooting plan scene list.",
  ],
  [
    "script_agent_decision.md",
    "agent-script-planning",
    "Script-stage orchestration: decide which script workspace step to run next and with what instructions.",
  ],
  [
    "script_agent_supervision.md",
    "agent-script-supervision",
    "Script-stage quality supervision: review skeleton, strategy, and script outputs against quality rules.",
  ],
  [
    "production_agent_decision.md",
    "agent-production-planning",
    "Production-stage orchestration: decide which production workspace step to run next.",
  ],
  [
    "production_agent_supervision.md",
    "agent-production-supervision",
    "Production-stage quality supervision: review plans, storyboards, and asset outputs.",
  ],
];

const PRODUCTION_SKILLS = [
  [
    "storyboard_prompt_techniques.md",
    "storyboard-prompt-techniques",
    "Advanced visual prompt techniques for storyboard keyframe generation.",
  ],
  [
    "storyboard_table_techniques.md",
    "storyboard-table-techniques",
    "Advanced shot-breakdown techniques for storyboard tables.",
  ],
];

function main() {
  assertSource();
  const novelBackups = readExistingNovelSkills();

  rmSync(LIBRARY, { recursive: true, force: true });
  mkdirSync(LIBRARY, { recursive: true });

  writeOverview("novel-skills", "Novel skill pack overview", [
    "# Novel Skills",
    "",
    "This package keeps MarkArtLand's novel-specific workflow skills together as child skills.",
  ]);
  for (const [name, raw] of novelBackups) {
    writeRawSkill(join(LIBRARY, "novel-skills", name), raw);
  }

  writeOverview("reference-skills", "Imported reference skill pack overview", [
    "# Reference Skills",
    "",
    "This package contains imported reference skills, grouped by their original source structure.",
  ]);
  writeTopLevelReferenceSkills();
  writeStorySkills();
  writeArtSkills();
  writeProductionSkills();

  console.log(`rebuilt ${relative(ROOT, LIBRARY)} from ${relative(ROOT, REFERENCE_SKILLS)}`);
}

function assertSource() {
  if (!existsSync(REFERENCE_SKILLS)) {
    throw new Error(`Reference skill source not found: ${REFERENCE_SKILLS}`);
  }
}

function readExistingNovelSkills() {
  const skills = new Map();
  for (const name of NOVEL_SKILL_NAMES) {
    const source = firstExistingPath([
      join(LIBRARY, "novel-skills", name, "SKILL.md"),
      join(LIBRARY, name, "SKILL.md"),
    ]);
    if (!existsSync(source)) {
      throw new Error(`Required novel skill is missing before rebuild: ${name}`);
    }
    skills.set(name, readFileSync(source, "utf8"));
  }
  return skills;
}

function firstExistingPath(paths) {
  return paths.find((path) => existsSync(path)) ?? paths[0];
}

function writeOverview(name, description, bodyLines) {
  writeSkillFile(join(LIBRARY, name), name, description, bodyLines.join("\n"), {
    disableModelInvocation: true,
  });
}

function writeTopLevelReferenceSkills() {
  for (const [file, name, description] of TOP_LEVEL_SKILLS) {
    const source = join(REFERENCE_SKILLS, file);
    const skillDir = join(LIBRARY, "reference-skills", "execution", name);
    copyReferenceFile(source, join(skillDir, "references", "source", file));
    writeSkillFile(skillDir, name, description, withCompatibility(readFile(source)));
  }
}

function writeStorySkills() {
  const root = join(REFERENCE_SKILLS, "story_skills");
  for (const entry of sortedDirs(root)) {
    const name = `genre-${kebab(entry.name)}`;
    const skillDir = join(LIBRARY, "reference-skills", "story-skills", name);
    copyReferenceTree(entry.path, join(skillDir, "references", "source"));
    copyImages(entry.path, join(skillDir, "assets"));

    const parts = [readFile(join(entry.path, "README.md"))];
    for (const file of sortedMarkdownFiles(join(entry.path, "driector_skills"))) {
      parts.push(readFile(file));
    }

    writeSkillFile(
      skillDir,
      name,
      `Genre playbook for ${entry.name.replace(/_/g, " ")} with narrative adaptation and director rules.`,
      withCompatibility(parts.join("\n\n---\n\n")),
    );
  }
}

function writeArtSkills() {
  const root = join(REFERENCE_SKILLS, "art_skills");
  for (const entry of sortedDirs(root)) {
    const name = `style-${kebab(entry.name)}`;
    const skillDir = join(LIBRARY, "reference-skills", "art-skills", name);
    copyReferenceTree(entry.path, join(skillDir, "references", "source"));
    copyImages(entry.path, join(skillDir, "assets"));

    const parts = [];
    for (const file of ["README.md", "prefix.md"]) {
      const source = join(entry.path, file);
      if (existsSync(source)) parts.push(readFile(source));
    }
    for (const dirName of ["art_prompt", "driector_skills"]) {
      for (const file of sortedMarkdownFiles(join(entry.path, dirName))) {
        parts.push(readFile(file));
      }
    }

    writeSkillFile(
      skillDir,
      name,
      `Director art style pack for ${entry.name.replace(/_/g, " ")} with prompt templates and visual rules.`,
      withCompatibility(parts.join("\n\n---\n\n")),
    );
  }
}

function writeProductionSkills() {
  for (const [file, name, description] of PRODUCTION_SKILLS) {
    const source = join(REFERENCE_SKILLS, "production_skills", file);
    const skillDir = join(LIBRARY, "reference-skills", "production-skills", name);
    copyReferenceFile(source, join(skillDir, "references", "source", file));
    writeSkillFile(skillDir, name, description, withCompatibility(readFile(source)));
  }
}

function withCompatibility(body) {
  return `${TOOL_MAP}\n---\n\n${adaptLegacyToolReferences(body).trim()}\n`;
}

function adaptLegacyToolReferences(text) {
  return text
    .replace(
      /`generate_assets_images\(\{ ids: \[资产id列表\] \}\)`/g,
      '`create_generation_task({ type: "asset_image_generation", relatedObject: { kind: "asset", id: 资产id } })`',
    )
    .replace(
      /调用 `create_generation_task\(\{ type: "asset_image_generation", relatedObject: \{ kind: "asset", id: 资产id \} \}\)` 生成图片（异步，发起即返回）/g,
      '对每个目标资产调用 `create_generation_task({ type: "asset_image_generation", relatedObject: { kind: "asset", id: 资产id } })`；如果目标来自衍生资产表，使用 `type: "derived_asset_generation"` 且 `relatedObject.kind: "derived_asset"`（异步，发起即返回）',
    );
}

function findReferenceSkillsDir() {
  if (!existsSync(refRoot)) return join(refRoot, "reference-skills", "data", "skills");
  for (const entry of sortedDirs(refRoot)) {
    const candidate = join(entry.path, "data", "skills");
    if (existsSync(candidate)) return candidate;
  }
  return join(refRoot, "reference-skills", "data", "skills");
}

function writeRawSkill(dir, raw) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), raw.trimEnd() + "\n", "utf8");
}

function writeSkillFile(dir, name, description, body, options = {}) {
  mkdirSync(dir, { recursive: true });
  const extra = options.disableModelInvocation ? "disable-model-invocation: true\n" : "";
  const raw = `---\nname: ${name}\ndescription: ${description}\nexecution: inject\n${extra}---\n\n${body.trim()}\n`;
  writeFileSync(join(dir, "SKILL.md"), raw, "utf8");
}

function copyReferenceTree(sourceRoot, destinationRoot) {
  if (!existsSync(sourceRoot)) return;
  for (const file of listFiles(sourceRoot)) {
    const relativePath = relative(sourceRoot, file);
    if (isImageFile(file)) continue;
    copyReferenceFile(file, join(destinationRoot, relativePath));
  }
}

function copyImages(sourceRoot, destinationRoot) {
  for (const file of listFiles(sourceRoot)) {
    if (!isImageFile(file)) continue;
    copyReferenceFile(file, join(destinationRoot, relative(sourceRoot, file)));
  }
}

function copyReferenceFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination);
}

function readFile(path) {
  return readFileSync(path, "utf8");
}

function sortedDirs(root) {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: join(root, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function sortedMarkdownFiles(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(root, entry.name))
    .sort((a, b) => basename(a).localeCompare(basename(b)));
}

function listFiles(root) {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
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

main();
