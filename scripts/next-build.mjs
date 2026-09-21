import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureRepositoryBuildState } from "./build-metadata.mjs";

const BUILD_ID_TIMEOUT_MS = 120_000;
const BUILD_METADATA_FILENAME = "markartland-build.json";
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Capture before Next runs: after the Windows shell build returns, starting a
// second Git child has proven unreliable and silently produced timeless builds.
const BUILD_GIT_STATE = captureRepositoryBuildState({ repositoryRoot: REPOSITORY_ROOT });

const result = spawnSync("next", ["build"], {
  env: {
    ...process.env,
    MARKARTLAND_DATA_DIR:
      process.env.MARKARTLAND_DATA_DIR || join(tmpdir(), "markartland-next-build-data"),
  },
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

function waitForBuildId() {
  const buildId = join(process.cwd(), ".next", "BUILD_ID");
  const deadline = Date.now() + BUILD_ID_TIMEOUT_MS;
  while (!existsSync(buildId) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return existsSync(buildId);
}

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
