/**
 * Web 生产构建的入口包装：先记下 Git 状态，再跑 `next build`，成功后写构建元数据。
 *
 * 进程角色：构建辅助。调用方是 `apps/web` 的 `build` 脚本
 * （`node ../../scripts/rimraf.mjs .next && node ../../scripts/next-build.mjs`），
 * 由 `pnpm build` / `turbo run build` 触发。
 * 数据流：本脚本 → `.next/markartland-build.json`（标记版本、构建时间、Git HEAD、工作区状态）
 * → 启动器判断这份构建能否复用（`scripts/markartland.mjs` 的 `hasCurrentRuntimeWebBuild`）。
 * 边界：只在构建成功且 `.next/BUILD_ID` 出现后写元数据；任何一步失败都以非零退出码结束，
 * 让上层与 CI 看到失败。
 * 平台差异：Windows 上 `next` 是 `.cmd` 包装，spawn 需要 shell；其他平台直接执行。
 * 不变量：Git 状态必须在 Next 启动前采集——Windows 上 shell 构建返回后再起 Git 子进程曾不可靠，
 * 结果写成没有 HEAD 的构建元数据（见 docs/fixlog/2026-09-13-后台构建产物陈旧导致provider不可见.md）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureRepositoryBuildState } from "./build-metadata.mjs";

/** 等 `.next/BUILD_ID` 落盘的上限，单位 ms。 */
const BUILD_ID_TIMEOUT_MS = 120_000;
/** 构建元数据的文件名（写在 `.next/` 下）；`version: 1` 是它的格式版本。 */
const BUILD_METADATA_FILENAME = "markartland-build.json";
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// 在 Next 之前采集：Windows 上 shell 构建返回后再起第二个 Git 子进程曾出现失败，
// 结果是悄悄产出没有 Git 身份的构建元数据。
const BUILD_GIT_STATE = captureRepositoryBuildState({ repositoryRoot: REPOSITORY_ROOT });

const result = spawnSync("next", ["build"], {
  env: {
    ...process.env,
    // 构建期指向临时 data root，避免构建过程碰真实用户数据（data root 的判定仍在
    // packages/db/src/dataRoot.ts）。
    MARKARTLAND_DATA_DIR:
      process.env.MARKARTLAND_DATA_DIR || join(tmpdir(), "markartland-next-build-data"),
  },
  // Windows 上 next 是 .cmd 包装，必须经 shell；这里已分别考虑两个平台。
  shell: process.platform === "win32",
  stdio: "inherit",
});

if (result.error || result.status !== 0) {
  console.error(
    result.error?.message ?? `next build exited with status ${result.status ?? "unknown"}`,
  );
  process.exitCode = 1;
} else if (!waitForBuildId()) {
  console.error("Next build returned before .next/BUILD_ID was available.");
  process.exitCode = 1;
} else {
  writeBuildMetadata();
}

/**
 * 轮询等 `.next/BUILD_ID` 出现——Next 在部分平台上先返回、后落盘。
 *
 * 脚本是同步流程，用 `Atomics.wait` 睡 200 ms 再探，最多等 `BUILD_ID_TIMEOUT_MS`。
 * 超时返回 `false`，调用方据此把这次构建判为失败。
 */
function waitForBuildId() {
  const buildId = join(process.cwd(), ".next", "BUILD_ID");
  const deadline = Date.now() + BUILD_ID_TIMEOUT_MS;
  while (!existsSync(buildId) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return existsSync(buildId);
}

/**
 * 把构建元数据写进 `<cwd>/.next/markartland-build.json`。
 *
 * 内容：格式版本 `1`（读取方只认 1）、ISO 格式的 `builtAt`，以及采集到的 Git 状态；
 * Git 不可用时省略 `gitHead` / `workingTree`，读取方会改按源码时间判断新鲜度。
 * 不含密钥或业务数据；重复构建覆盖写，是幂等的派生状态更新。
 */
function writeBuildMetadata() {
  const rootDir = process.cwd();
  const metadata = {
    version: 1,
    builtAt: new Date().toISOString(),
    ...(BUILD_GIT_STATE ?? {}),
  };
  writeFileSync(
    join(rootDir, ".next", BUILD_METADATA_FILENAME),
    `${JSON.stringify(metadata)}\n`,
    "utf8",
  );
}
