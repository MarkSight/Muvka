/**
 * turbo 任务图的顺序契约：读构建产物的测试任务必须排在产生该产物的构建任务之后。
 *
 * 为何要锁：`pnpm test`（即 `turbo run test`）里 `@markartland/web#test` 依赖 `^build`，会把
 * `@markartland/skills#build` 拉进同一张图；若 `skills#test` 只依赖 `^build`，两者是兄弟任务、
 * 并发执行。`TURBO_FORCE=true` 下 `skills#build` 真实重跑 copy-skill-library（先删 `dist/library`
 * 再复制），正在读 `dist/library` 的 `productionSkillSemantics.test.ts` 就会偶发 ENOENT。
 * 断言用 `turbo run test --dry=json` 的真实依赖解析，而不是读 turbo.json 文本，配置写法变了也能守住。
 * fixlog：docs/fixlog/2026-10-05-skills-test-dist-race.md
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 读构建产物（dist）的测试任务 → 它必须等待的构建任务。新增此类测试时在这里登记。 */
const DIST_READING_TESTS = {
  "@markartland/skills#test": "@markartland/skills#build",
};

function dryRunTestGraph() {
  const turboBin = resolve(repoRoot, "node_modules", "turbo", "bin", "turbo");
  const result = spawnSync(process.execPath, [turboBin, "run", "test", "--dry=json"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
  });
  assert.equal(result.status, 0, `turbo dry-run failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test("regression: skills 测试与 dist 重建并发导致 ENOENT（2026-10-05）", () => {
  const graph = dryRunTestGraph();
  const tasks = new Map(graph.tasks.map((task) => [task.taskId, task]));
  for (const [testTask, buildTask] of Object.entries(DIST_READING_TESTS)) {
    const task = tasks.get(testTask);
    assert.ok(task, `${testTask} missing from turbo test graph`);
    assert.ok(
      task.dependencies.includes(buildTask),
      `${testTask} reads ${buildTask} output but does not depend on it: ${JSON.stringify(task.dependencies)}`,
    );
  }
});
