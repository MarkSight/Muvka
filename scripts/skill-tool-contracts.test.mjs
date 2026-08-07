import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const libraryRoot = join(repoRoot, "packages", "skills", "library");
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

function parseAllowedTools(raw, path) {
  const frontmatter = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  assert.ok(frontmatter, `${path}: missing frontmatter`);
  const value = frontmatter.match(/^allowed-tools:\s*\[([^\]]*)\]\s*$/m)?.[1];
  assert.notEqual(value, undefined, `${path}: missing allowed-tools`);
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

test("every built-in skill declares only canonical runtime tools", async () => {
  const files = await skillFiles(libraryRoot);
  // 当前已跟踪库总数；新增或删除库内容时应同时更新本断言与 loader 契约。
  assert.equal(files.length, 216, "unexpected built-in skill count");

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
    if (tools.length === 0) errors.push(`${path}: allowed-tools is empty`);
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
    if (!raw.includes("## Runtime Tool Use")) {
      errors.push(`${path}: missing Runtime Tool Use section`);
    }
  }

  assert.deepEqual(errors, []);
});
