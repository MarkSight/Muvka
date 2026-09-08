import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const libraryRoot = join(repoRoot, "packages", "skills", "library");
const distLibraryRoot = join(repoRoot, "packages", "skills", "dist", "library");
const canonicalTools = new Set([
  "read_project_state",
  "write_project_state",
  "write_storyboard_rows",
  "search_creative_memory",
  "create_generation_task",
  "cancel_task",
  "cancel_all_tasks",
  "manage_todos",
  "request_user_feedback",
  "invoke_skill",
  "read_skill_resource",
]);
const obsoletePattern =
  /\b(?:get_planData|get_novel_events|get_novel_text|get_script_content|get_flowData|add_flowData_storyboard|add_deriveAsset|set_planData_[A-Za-z0-9_]*|insert_script_to_sqlite|run_sub_agent_[A-Za-z0-9_{}]*|run_supervision_agent|deepRetrieve|generate_storyboard_images|set_plane|set_flowData)\b/g;
const canonicalCallNames = [
  "read_project_state",
  "write_project_state",
  "write_storyboard_rows",
  "search_creative_memory",
  "create_generation_task",
  "cancel_task",
  "cancel_all_tasks",
  "manage_todos",
  "request_user_feedback",
  "invoke_skill",
  "read_skill_resource",
];

async function skillFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await skillFiles(path)));
    else if (entry.isFile() && entry.name === "SKILL.md") files.push(path);
  }
  return files;
}

/** Match the first YAML frontmatter block, tolerating leading comment lines. */
function parseFrontmatter(raw) {
  // Match the first occurrence of ---...---, skipping any leading lines that
  // start with # (e.g. # production_v1: keep).
  const fm = raw.match(/(?:^|\n)(---\r?\n[\s\S]*?\r?\n---)/);
  return fm ? fm[1] : null;
}

function parseAllowedTools(raw, path) {
  const block = parseFrontmatter(raw);
  assert.ok(block, `${path}: missing frontmatter`);
  const body = block.replace(/^---\r?\n/, "").replace(/\r?\n---$/, "");
  const value = body.match(/^allowed-tools:\s*\[([^\]]*)\]\s*$/m)?.[1];
  assert.notEqual(value, undefined, `${path}: missing allowed-tools`);
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseFrontmatterValue(raw, key) {
  const block = parseFrontmatter(raw);
  if (!block) return undefined;
  const body = block.replace(/^---\r?\n/, "").replace(/\r?\n---$/, "");
  const match = body.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function hasProductionV1Marker(raw, value) {
  return new RegExp(`^# production_v1:\\s*${value}\\s*$`, "m").test(raw);
}

test("every built-in skill declares only canonical runtime tools", async () => {
  const files = await skillFiles(libraryRoot);
  // 当前已跟踪库总数；新增或删除库内容时应同时更新本断言与 loader 契约。
  assert.equal(files.length, 221, "unexpected built-in skill count");

  const errors = [];
  for (const file of files) {
    const raw = await readFile(file, "utf8");
    const path = relative(repoRoot, file);
    if (path.startsWith("packages/skills/library/scenario-workflows/")) {
      assert.match(
        raw,
        /^disable-model-invocation:\s*true\s*$/m,
        `${path}: scenario-workflows must disable model invocation`,
      );
    }
    const tools = parseAllowedTools(raw, path);
    if (
      tools.length === 0 &&
      !path.replace(/\\/g, "/").startsWith("packages/skills/library/scenario-policies/")
    ) {
      errors.push(`${path}: allowed-tools is empty`);
    }
    for (const tool of tools) {
      if (!canonicalTools.has(tool)) errors.push(`${path}: unknown tool ${tool}`);
    }
    const obsolete = [...raw.matchAll(obsoletePattern)].map((match) => match[0]);
    if (obsolete.length > 0) {
      errors.push(`${path}: obsolete tools ${[...new Set(obsolete)].join(", ")}`);
    }
    for (const name of canonicalCallNames) {
      const invalidCall = new RegExp(`\\b${name}\\s*\\(\\s*(?!\\{)`, "g");
      if (invalidCall.test(raw)) {
        errors.push(`${path}: ${name} examples must use one object argument`);
      }
    }
    if (
      !raw.includes("## Runtime Tool Use") &&
      !path.replace(/\\/g, "/").startsWith("packages/skills/library/scenario-policies/")
    ) {
      errors.push(`${path}: missing Runtime Tool Use section`);
    }
  }

  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------
// M-02: production_v1 skill contracts
// ---------------------------------------------------------------------------

test("production_v1:keep skills exist in dist/library/ (build is up-to-date)", async () => {
  if (!existsSync(distLibraryRoot)) {
    // No dist yet, skip
    return;
  }

  const distFiles = await skillFiles(distLibraryRoot);
  const distNames = new Set(distFiles.map((f) => relative(distLibraryRoot, f)));

  const libFiles = await skillFiles(libraryRoot);
  const missing = [];

  for (const libFile of libFiles) {
    const raw = await readFile(libFile, "utf8");
    if (!hasProductionV1Marker(raw, "keep")) continue;
    const rel = relative(libraryRoot, libFile);
    if (!distNames.has(rel)) {
      missing.push(rel);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `production_v1:keep skills missing from dist/library/ (run pnpm build):\n${missing.join("\n")}`,
  );
});

test("production_v1:keep skills have appropriate allowed-tools and disable-model-invocation", async () => {
  const files = await skillFiles(libraryRoot);
  const errors = [];

  for (const file of files) {
    const raw = await readFile(file, "utf8");
    if (!hasProductionV1Marker(raw, "keep")) continue;
    const path = relative(repoRoot, file);

    const name = parseFrontmatterValue(raw, "name");
    assert.ok(name, `${path}: production_v1:keep skill missing name`);

    const tools = parseAllowedTools(raw, path);
    // Keep skills typically have limited tools — they should not be empty
    // (scenario-workflows with invoke_skill is fine, but bare [] is unexpected for keep)
    if (tools.length === 0) {
      errors.push(`${path}: production_v1:keep skill has empty allowed-tools`);
    }

    for (const tool of tools) {
      if (!canonicalTools.has(tool)) {
        errors.push(`${path}: production_v1:keep skill declares non-canonical tool ${tool}`);
      }
    }

    // Keep skills in scenario-workflows must disable model invocation
    if (path.startsWith("packages/skills/library/scenario-workflows/")) {
      assert.match(
        raw,
        /^disable-model-invocation:\s*true\s*$/m,
        `${path}: scenario-workflows production_v1:keep skill must disable model invocation`,
      );
    }

    // Keep skills must have a description
    const description = parseFrontmatterValue(raw, "description");
    if (!description) {
      errors.push(`${path}: production_v1:keep skill missing description`);
    }
  }

  assert.deepEqual(errors, []);
});

test("production_v1:source-only skills are excluded from dist/library/", async () => {
  if (!existsSync(distLibraryRoot)) return;

  const distFiles = await skillFiles(distLibraryRoot);
  const distNames = new Set(distFiles.map((f) => relative(distLibraryRoot, f)));

  const libFiles = await skillFiles(libraryRoot);
  const leaked = [];

  for (const libFile of libFiles) {
    const raw = await readFile(libFile, "utf8");
    if (!hasProductionV1Marker(raw, "source-only")) continue;
    const rel = relative(libraryRoot, libFile);
    if (distNames.has(rel)) {
      leaked.push(rel);
    }
  }

  assert.deepEqual(
    leaked,
    [],
    `production_v1:source-only skills leaked into dist/library/:\n${leaked.join("\n")}`,
  );
});

test("scenario-policy production_policy skills pass contract validation", async () => {
  // Scenario-policy skills (ad-series, comic-drama, game-promo) are
  // production policy skills that must have specific frontmatter fields.
  const policyDir = join(libraryRoot, "scenario-policies");
  if (!existsSync(policyDir)) return;

  const files = await skillFiles(policyDir);
  assert.ok(files.length >= 1, "expected at least one scenario-policy skill");

  const errors = [];
  for (const file of files) {
    const raw = await readFile(file, "utf8");
    const path = relative(repoRoot, file);

    const name = parseFrontmatterValue(raw, "name");
    if (!name) errors.push(`${path}: missing name`);

    const description = parseFrontmatterValue(raw, "description");
    if (!description) errors.push(`${path}: missing description`);

    const tools = parseAllowedTools(raw, path);
    // Policy skills should have empty allowed-tools (they don't invoke tools directly)
    if (tools.length !== 0) {
      errors.push(
        `${path}: policy skill should have empty allowed-tools, got [${tools.join(", ")}]`,
      );
    }

    if (!raw.includes("## Rules")) {
      errors.push(`${path}: policy skill missing ## Rules section`);
    }
  }

  assert.deepEqual(errors, []);
});
