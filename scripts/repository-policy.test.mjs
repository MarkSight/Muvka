/**
 * 仓库级一致性的目录扫描守卫：行尾策略、CI 退役，
 * 以及技能库与 `dist/library` 的标记一致性。
 *
 * 为什么用源码/全仓文本断言：这些规则本身就是「文件里不得出现什么」——
 * 裸 CR、`.github/workflows`、`dist` 与源不一致，运行起来无法观察，只能扫文本与目录。
 * 守护的契约：LF/CRLF 策略全线成立（`.bat/.cmd/.ps1` 用 CRLF）；
 * 不跟踪任何 CI workflow；`production_v1` 标记与 `dist/library` 一致
 * （标 `keep` 的必须在、标 `source-only` 的必须不在、dist 不许多出源里没有的目录）；
 * `dist/library` 不得被手工改过；库里的 SKILL.md 都有 `name`/`description` 的 frontmatter。
 * `dist` 不存在时相关用例直接跳过（没构建过就无从对账）。
 * 来源：docs/backlogs/2026-09-06-unified-creation/M-backlog.md（M-02）与
 * scripts/repository-policy.mjs 的文件头不变量。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  distNotSourceEditedViolations,
  expectedLineEnding,
  isBinary,
  lineEndingViolation,
  normalizeTextLineEndings,
  productionV1MarkerViolations,
  speechApiViolations,
  trackedFiles,
  yamlFrontmatterViolations,
} from "./repository-policy.mjs";

test("tracked text files use the repository line-ending policy", () => {
  const violations = [];

  for (const path of trackedFiles()) {
    const content = readFileSync(path);
    const violation = lineEndingViolation(path, content);
    if (violation) violations.push(violation);
  }

  assert.deepEqual(
    violations,
    [],
    `tracked files violate the repository line-ending policy:\n${violations.join("\n")}`,
  );
});

test("default formatter checks exclude local isolated worktrees", () => {
  const config = JSON.parse(readFileSync("biome.json", "utf8"));

  assert.ok(config.files.ignore.includes(".worktrees"));
});

// 仅在存在本地工作流目录的检出里有意义；公开导出树没有该目录，整条跳过。
test(
  "regression: local agent traces stay out of the Biome walk",
  { skip: !existsSync(".markgate") },
  () => {
    const config = JSON.parse(readFileSync("biome.json", "utf8"));

    assert.ok(config.files.ignore.some((entry) => entry.endsWith("/traces")));
  },
);

// 本地开发检出的约定：验证只在本机完成。公开导出树不带该约定，整条跳过。
test(
  "no CI workflows are tracked in the development checkout",
  { skip: !existsSync(".markgate") },
  () => {
    const workflows = trackedFiles().filter((path) => path.startsWith(".github/workflows/"));

    assert.deepEqual(
      workflows,
      [],
      `GitHub Actions is intentionally retired on this account; found:\n${workflows.join("\n")}`,
    );
  },
);

test("expectedLineEnding returns CRLF for .bat/.cmd/.ps1 and LF otherwise", () => {
  assert.equal(expectedLineEnding("foo.cmd"), "CRLF");
  assert.equal(expectedLineEnding("foo.bat"), "CRLF");
  assert.equal(expectedLineEnding("foo.ps1"), "CRLF");
  assert.equal(expectedLineEnding("foo.txt"), "LF");
  assert.equal(expectedLineEnding("foo.md"), "LF");
  assert.equal(expectedLineEnding("foo"), "LF");
});

test("isBinary detects NUL byte and leaves text files alone", () => {
  assert.equal(isBinary(Buffer.from("hello")), false);
  assert.equal(isBinary(Buffer.from("hello\0")), true);
  assert.equal(isBinary(Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f])), false);
  assert.equal(isBinary(Buffer.from([0x00, 0x01, 0x02])), true);
});

test("lineEndingViolation detects bare CR, bare LF in CRLF files, and CRLF in LF files", () => {
  // LF 文件
  assert.equal(lineEndingViolation("foo.txt", Buffer.from("a\nb")), null);
  assert.equal(lineEndingViolation("foo.txt", Buffer.from("a\r\nb")), "foo.txt (expected LF)");
  assert.equal(lineEndingViolation("foo.txt", Buffer.from("a\rb")), "foo.txt (expected LF)");
  // CRLF 文件
  assert.equal(lineEndingViolation("foo.cmd", Buffer.from("a\r\nb")), null);
  assert.equal(lineEndingViolation("foo.cmd", Buffer.from("a\nb")), "foo.cmd (expected CRLF)");
  assert.equal(lineEndingViolation("foo.cmd", Buffer.from("a\rb")), "foo.cmd (expected CRLF)");
  // 空文件
  assert.equal(lineEndingViolation("foo.txt", Buffer.from("")), null);
});

test("normalizeTextLineEndings converts CRLF and bare CR to LF for non-Windows extensions", () => {
  assert.equal(normalizeTextLineEndings("foo.txt", "a\r\nb\rc\nd"), "a\nb\nc\nd");
  assert.equal(normalizeTextLineEndings("foo.md", "a\r\nb"), "a\nb");
  assert.equal(normalizeTextLineEndings("foo.txt", "a\nb"), "a\nb");
  assert.equal(normalizeTextLineEndings("foo", "a\r\nb\rc"), "a\nb\nc");
});

test("normalizeTextLineEndings converts to CRLF for Windows extensions", () => {
  assert.equal(normalizeTextLineEndings("foo.cmd", "a\r\nb\rc\nd"), "a\r\nb\r\nc\r\nd");
  assert.equal(normalizeTextLineEndings("foo.bat", "a\nb"), "a\r\nb");
  assert.equal(normalizeTextLineEndings("foo.ps1", "a\nb"), "a\r\nb");
});

// ── M-02：production_v1 标记一致性 ──────────────────────────────────────────────

test("production_v1:keep skills are present in dist/library/", () => {
  // 构建过期时这条可能暂时失败，属预期；跑 `pnpm build` 刷新 dist。
  const violations = productionV1MarkerViolations();
  if (!existsSync(resolve("packages/skills/dist/library"))) {
    // 还没构建过，跳过。
    return;
  }
  const keepViolations = violations.filter((v) => v.includes("production_v1:keep"));
  assert.deepEqual(
    keepViolations,
    [],
    `production_v1:keep skills missing from dist:\n${keepViolations.join("\n")}`,
  );
});

test("production_v1:source-only skills are absent from dist/library/", () => {
  const violations = productionV1MarkerViolations();
  if (!existsSync(resolve("packages/skills/dist/library"))) {
    return;
  }
  const sourceOnlyViolations = violations.filter((v) => v.includes("production_v1:source-only"));
  assert.deepEqual(
    sourceOnlyViolations,
    [],
    `production_v1:source-only skills leaked into dist:\n${sourceOnlyViolations.join("\n")}`,
  );
});

test("no dist artifacts exist without a corresponding library source", () => {
  const violations = productionV1MarkerViolations();
  if (!existsSync(resolve("packages/skills/dist/library"))) {
    return;
  }
  const orphanedViolations = violations.filter((v) =>
    v.includes("present in dist but missing from library"),
  );
  assert.deepEqual(
    orphanedViolations,
    [],
    `dist files with no library source:\n${orphanedViolations.join("\n")}`,
  );
});

// ── M-02：dist/library 不得被当作源码直接编辑 ─────────────────────────────────────────

test("dist/library/ content matches library/ source (not source-edited)", () => {
  const violations = distNotSourceEditedViolations();
  if (!existsSync(resolve("packages/skills/dist/library"))) {
    return;
  }
  assert.deepEqual(
    violations,
    [],
    `dist/library/ SKILL.md files differ from library source:\n${violations.join("\n")}`,
  );
});

// ── M-02：SKILL.md 的 YAML frontmatter 有效性 ──────────────────────────────────

test("every SKILL.md in library/ has valid YAML frontmatter with name and description", () => {
  const violations = yamlFrontmatterViolations();
  const libViolations = violations.filter((v) => v.includes("packages/skills/library"));
  assert.deepEqual(
    libViolations,
    [],
    `library/ SKILL.md frontmatter issues:\n${libViolations.join("\n")}`,
  );
});

test("every SKILL.md in dist/library/ has valid YAML frontmatter with name and description", () => {
  const violations = yamlFrontmatterViolations();
  if (!existsSync(resolve("packages/skills/dist/library"))) {
    return;
  }
  const distViolations = violations.filter((v) => v.includes("packages/skills/dist/library"));
  assert.deepEqual(
    distViolations,
    [],
    `dist/library/ SKILL.md frontmatter issues:\n${distViolations.join("\n")}`,
  );
});

// ── D-813：浏览器内置语音识别接口 tripwire ───────────────────────────────────────────

/** 用 vitest 临时根目录下造一个最小 `apps/web/src` 夹具，返回根目录。 */
function makeSpeechFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "speech-tripwire-"));
  for (const [rel, text] of Object.entries(files)) {
    const target = join(root, "apps", "web", "src", rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, text);
  }
  return root;
}

test("speech tripwire reports file and line for the built-in recognition constructor and prefixed variants", () => {
  const root = makeSpeechFixture({
    "lib/clean.ts": "export const label = 'Speech recognition model';\n",
    "lib/bad.ts": "const a = 1;\nconst Ctor = window.webkitSpeechRecognition;\n",
    "components/Bad.tsx": "const r = new SpeechRecognition();\n",
    "lib/node_modules/ignored.ts": "new SpeechRecognition();\n",
  });
  try {
    const violations = speechApiViolations({ rootDir: root });
    assert.equal(violations.length, 2);
    assert.ok(violations.some((v) => v.includes("lib/bad.ts:2")));
    assert.ok(violations.some((v) => v.includes("components/Bad.tsx:1")));
    assert.ok(!violations.some((v) => v.includes("clean.ts")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("speech tripwire passes on a clean source tree and on the real apps/web/src", () => {
  const root = makeSpeechFixture({ "lib/ok.ts": "export const x = 1;\n" });
  try {
    assert.deepEqual(speechApiViolations({ rootDir: root }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(speechApiViolations(), []);
});
