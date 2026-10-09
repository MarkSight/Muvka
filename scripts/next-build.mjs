/**
 * Web 生产构建的入口包装：先记下 Git 状态，再跑 `next build`，成功后写构建元数据。
 *
 * 进程角色：构建辅助。调用方是 `apps/web` 的 `build` 脚本
 * （`node ../../scripts/next-build.mjs`），
 * 由 `pnpm build` / `turbo run build` 触发。
 * 数据流：本脚本 → `.next/markartland-build.json`（标记版本、构建时间、Git HEAD、工作区状态）
 * → 启动器判断这份构建能否复用（`scripts/markartland.mjs` 的 `hasCurrentRuntimeWebBuild`）。
 * 边界：只在构建成功且 `.next/BUILD_ID` 出现后写元数据；任何一步失败都以非零退出码结束，
 * 让上层看到失败。旧成功标记先失效，编译缓存由 Next 复用；旧输出由 Next 自带清理处理。
 * 避让：运行实例锁存活时本目录的 `.next` 正被 `next start` 服务，输出改道 `.next-verify`
 * 且不碰 `.next` 内任何文件（含旧标记），判定与提示见 `web-dist-dir.mjs`
 * （docs/designs/2026-10-09-build-avoid-serving-instance.md）。
 * 平台差异：已分别考虑 Windows / macOS，均用当前 Node 直接执行 Next CLI，不经过 shell。
 * 不变量：Git 状态必须在 Next 启动前采集——Windows 上 shell 构建返回后再起 Git 子进程曾不可靠，
 * 结果写成没有 HEAD 的构建元数据（见 docs/fixlog/2026-09-13-后台构建产物陈旧导致provider不可见.md）。
 * 被 `runtime-dependency-policy.test.mjs` 按源码文本扫描，检查 Git 采集早于 Next 子进程。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureRepositoryBuildState } from "./build-metadata.mjs";
import { SERVING_INSTANCE_DIST_DIR, resolveWebBuildDistDir } from "./web-dist-dir.mjs";

/** 等 `.next/BUILD_ID` 落盘的上限，单位 ms。 */
const BUILD_ID_TIMEOUT_MS = 120_000;
/** 构建元数据的文件名（写在 `.next/` 下）；`version: 1` 是它的格式版本。 */
const BUILD_METADATA_FILENAME = "markartland-build.json";
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { distDir: resolvedDistDir, servingLock } = resolveWebBuildDistDir({
  cwd: process.cwd(),
});
if (servingLock) {
  console.warn(
    `A MarkArtLand runtime instance (pid ${servingLock.pid}) is serving this web build; ` +
      `output redirected to ${SERVING_INSTANCE_DIST_DIR} to keep the running instance intact.`,
  );
}
const BUILD_DIRECTORY = resolve(process.cwd(), resolvedDistDir);
const requireFromWeb = createRequire(join(process.cwd(), "package.json"));
const nextCli = requireFromWeb.resolve("next/dist/bin/next");
// 改道构建会让 Next 把跟踪文件 next-env.d.ts 的 routes 引用写成隔离目录；悬空引用让别的
// checkout 的 typecheck 报 TS6053（2026-10-09 主仓实测）。构建后恢复快照，普通构建不干预。
const NEXT_ENV_FILE = join(process.cwd(), "next-env.d.ts");
const nextEnvSnapshot = existsSync(NEXT_ENV_FILE) ? readFileSync(NEXT_ENV_FILE, "utf8") : null;
// 不清 cache：Next 默认会清旧输出并保留编译缓存。提前废弃成功标记，防止配置阶段失败后
// 仍把上次产物判为可启动。
for (const marker of ["BUILD_ID", BUILD_METADATA_FILENAME]) {
  rmSync(join(BUILD_DIRECTORY, marker), { force: true, maxRetries: 10, retryDelay: 200 });
}
// 在 Next 之前采集：Windows 上 shell 构建返回后再起第二个 Git 子进程曾出现失败，
// 结果是悄悄产出没有 Git 身份的构建元数据。
const BUILD_GIT_STATE = captureRepositoryBuildState({ repositoryRoot: REPOSITORY_ROOT });

const result = spawnSync(process.execPath, [nextCli, "build"], {
  env: {
    ...process.env,
    // dist 目录以避让判定为准显式下传，保证 next.config.ts 的 distDir 与标记写入目录一致。
    MARKARTLAND_NEXT_DIST_DIR: resolvedDistDir,
    // 构建期指向临时 data root，避免构建过程碰真实用户数据（data root 的判定仍在
    // packages/db/src/dataRoot.ts）。
    MARKARTLAND_DATA_DIR:
      process.env.MARKARTLAND_DATA_DIR || join(tmpdir(), "markartland-next-build-data"),
  },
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

if (
  servingLock &&
  nextEnvSnapshot !== null &&
  existsSync(NEXT_ENV_FILE) &&
  readFileSync(NEXT_ENV_FILE, "utf8") !== nextEnvSnapshot
) {
  writeFileSync(NEXT_ENV_FILE, nextEnvSnapshot, "utf8");
}

/**
 * 轮询等 `.next/BUILD_ID` 出现——Next 在部分平台上先返回、后落盘。
 *
 * 脚本是同步流程，用 `Atomics.wait` 睡 200 ms 再探，最多等 `BUILD_ID_TIMEOUT_MS`。
 * 超时返回 `false`，调用方据此把这次构建判为失败。
 */
function waitForBuildId() {
  const buildId = join(BUILD_DIRECTORY, "BUILD_ID");
  const deadline = Date.now() + BUILD_ID_TIMEOUT_MS;
  while (!existsSync(buildId) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return existsSync(buildId);
}

/**
 * 把构建元数据写进本次输出目录的 `markartland-build.json`。
 *
 * 内容：格式版本 `1`（读取方只认 1）、ISO 格式的 `builtAt`，以及采集到的 Git 状态；
 * Git 不可用时省略 `gitHead` / `workingTree`，读取方会改按源码时间判断新鲜度。
 * 不含密钥或业务数据；重复构建覆盖写，是幂等的派生状态更新。
 */
function writeBuildMetadata() {
  const metadata = {
    version: 1,
    builtAt: new Date().toISOString(),
    ...(BUILD_GIT_STATE ?? {}),
  };
  writeFileSync(
    join(BUILD_DIRECTORY, BUILD_METADATA_FILENAME),
    `${JSON.stringify(metadata)}\n`,
    "utf8",
  );
}
