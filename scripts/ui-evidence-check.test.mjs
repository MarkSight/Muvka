/**
 * `ui-evidence-check.mjs` 的分支测试：路径分类、证据节切分与裁决。守护的契约是
 * docs/design-rules/design-governance.md §4（UI 改动必须有 Dark / Light 视觉证据或「不涉及」声明）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classifyChangedFiles,
  evaluateEvidence,
  extractEvidenceSection,
  main,
} from "./ui-evidence-check.mjs";

test("页面、组件、样式与 tailwind 配置算 UI 路径，测试与服务端文件不算", () => {
  const { ui, other } = classifyChangedFiles([
    "apps/web/src/app/page.tsx",
    "apps/web/src/app/api/projects/route.ts",
    "apps/web/src/components/StateChip.tsx",
    "apps/web/src/components/StateChip.test.tsx",
    "apps/web/src/app/tokens.css",
    "apps\\web\\tailwind.config.ts",
    "apps/web/src/lib/server/commerce.ts",
    "docs/dev-rules/README.md",
  ]);
  assert.deepEqual(ui, [
    "apps/web/src/app/page.tsx",
    "apps/web/src/components/StateChip.tsx",
    "apps/web/src/app/tokens.css",
    "apps/web/tailwind.config.ts",
  ]);
  assert.equal(other.length, 4);
});

test("证据节按标题切分，到下一个同级标题为止；缺节返回 null", () => {
  const md = [
    "# 任务",
    "## 视觉证据",
    "- Dark：已目检（内置浏览器，/projects）",
    "- Light：未目检：本轮只改 Dark 专属 token",
    "## 决策记录",
    "- x",
  ].join("\n");
  assert.equal(
    extractEvidenceSection(md),
    "- Dark：已目检（内置浏览器，/projects）\n- Light：未目检：本轮只改 Dark 专属 token",
  );
  assert.equal(extractEvidenceSection("# 任务\n## 决策记录\n- x"), null);
});

test("Dark 与 Light 各有已目检或未目检原因才通过", () => {
  assert.equal(
    evaluateEvidence("- Dark：已目检（Playwright）\n- Light：已目检（Playwright）").ok,
    true,
  );
  assert.equal(evaluateEvidence("- Dark：已目检\n- Light：未目检：无 Light 专属改动").ok, true);
  const missingLight = evaluateEvidence("- Dark：已目检");
  assert.equal(missingLight.ok, false);
  assert.match(missingLight.reasons.join(" "), /Light/);
  const vague = evaluateEvidence("- Dark：看起来没问题\n- Light：应该也没问题");
  assert.equal(vague.ok, false);
  assert.equal(vague.reasons.length, 2);
});

test("「不涉及：理由」整节通过；缺节与空节失败", () => {
  assert.equal(evaluateEvidence("不涉及：只改了 className 的排序，computed 值逐值一致").ok, true);
  assert.equal(evaluateEvidence(null).ok, false);
  assert.equal(evaluateEvidence("").ok, false);
});

test("main：未命中 UI 路径 SKIP 退出 0；命中且缺节退出 1；缺 --task 退出 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "ui-evidence-"));
  const task = join(dir, "task.md");
  writeFileSync(task, "# 任务\n## 决策记录\n- x\n", "utf8");
  assert.equal(main(["--task", task, "--changed-files", "docs/README.md"]), 0);
  assert.equal(main(["--task", task, "--changed-files", "apps/web/src/components/A.tsx"]), 1);
  writeFileSync(task, "# 任务\n## 视觉证据\n不涉及：纯重命名\n", "utf8");
  assert.equal(main(["--task", task, "--changed-files", "apps/web/src/components/A.tsx"]), 0);
  assert.equal(main(["--changed-files", "apps/web/src/components/A.tsx"]), 2);
});
