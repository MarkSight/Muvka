/**
 * 技能库工具契约的目录扫描守卫：SKILL.md 只能声明运行时可用的规范工具与调用写法。
 *
 * 为什么用源码文本断言：技能是模型运行时读的 Markdown，没有可调用的接口；而这里守的是
 * 「文档里写了什么」——工具名拼错、残留已退役的工具名、示例写成多参数调用，都只有扫文本才能发现。
 * 守护的契约：库内每个 SKILL.md 的 `allowed-tools` 只含规范工具名；不得出现已退役工具与旧调用名；
 * 工具示例必须是一个对象参数；都要有 `## Runtime Tool Use` 分节（scenario-policies 例外）；
 * `production_v1:keep` 的技能必须出现在 `dist/library` 且声明完整；`source-only` 的必须不在；
 * scenario-policies 的策略技能 `allowed-tools` 必须为空并带 `## Rules`。
 * 扫描对象是真实技能库目录（含 `dist` 副本），`dist` 不存在时相关用例跳过。
 * 来源：docs/backlogs/2026-09-06-unified-creation/M-backlog.md（M-02）与
 * docs/fixlog/20260729-skill-tool-contract-repair.md。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const libraryRoot = join(repoRoot, "packages", "skills", "library");
const distLibraryRoot = join(repoRoot, "packages", "skills", "dist", "library");
/** 运行时真实存在的工具名；新增工具要同时改这里与 agent 侧的工具注册。 */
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
/** 已退役的工具与调用名；这些名字一旦出现在技能文本里就算违规。 */
const obsoletePattern =
  /\b(?:get_planData|get_novel_events|get_novel_text|get_script_content|get_flowData|add_flowData_storyboard|add_deriveAsset|set_planData_[A-Za-z0-9_]*|insert_script_to_sqlite|run_sub_agent_[A-Za-z0-9_{}]*|run_supervision_agent|deepRetrieve|generate_storyboard_images|set_plane|set_flowData)\b/g;
/** 规范工具名列表，用于检查「调用示例只传一个对象参数」。 */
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

/** 递归收集目录下所有 SKILL.md 的绝对路径。 */
async function skillFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await skillFiles(path)));
    else if (entry.isFile() && entry.name === "SKILL.md") files.push(path);
  }
  return files;
}

/** 匹配第一个 YAML frontmatter 块，容忍正文前夹注释行。 */
function parseFrontmatter(raw) {
  // 取第一个 `---`…`---` 块，跳过以 `#` 开头的行（例如 `# production_v1: keep`）。
  const fm = raw.match(/(?:^|\n)(---\r?\n[\s\S]*?\r?\n---)/);
  return fm ? fm[1] : null;
}

/** 解析 frontmatter 里的 `allowed-tools` 数组；块缺失或没有该键直接断言失败。 */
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

/** 按 key 取 frontmatter 的单行值；块缺失或键不存在返回 `undefined`。 */
function parseFrontmatterValue(raw, key) {
  const block = parseFrontmatter(raw);
  if (!block) return undefined;
  const body = block.replace(/^---\r?\n/, "").replace(/\r?\n---$/, "");
  const match = body.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

/** 技能文本里是否带 `# production_v1: <value>` 标记行（可出现在文件任意位置）。 */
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

// ── M-02：production_v1 技能契约 ───────────────────────────────────────────────

test("production_v1:keep skills exist in dist/library/ (build is up-to-date)", async () => {
  if (!existsSync(distLibraryRoot)) {
    // 还没构建过 dist，跳过。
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
    // keep 技能的工具通常收窄，但空数组是意外的——scenario-workflows 里给 invoke_skill 才算正常。
    if (tools.length === 0) {
      errors.push(`${path}: production_v1:keep skill has empty allowed-tools`);
    }

    for (const tool of tools) {
      if (!canonicalTools.has(tool)) {
        errors.push(`${path}: production_v1:keep skill declares non-canonical tool ${tool}`);
      }
    }

    // scenario-workflows 里的 keep 技能必须关掉模型自主调用
    if (path.startsWith("packages/skills/library/scenario-workflows/")) {
      assert.match(
        raw,
        /^disable-model-invocation:\s*true\s*$/m,
        `${path}: scenario-workflows production_v1:keep skill must disable model invocation`,
      );
    }

    // keep 技能必须有 description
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
  // scenario-policies 下的策略技能（广告投放、漫画剧、游戏推广）与执行技能不同，
  // 要求特定的 frontmatter 字段。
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
    // 策略技能不直接调工具，allowed-tools 必须是空数组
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
