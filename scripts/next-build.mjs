import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUILD_ID_TIMEOUT_MS = 120_000;
const BUILD_METADATA_FILENAME = "markartland-build.json";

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
  };
  const gitHead = gitOutput(rootDir, ["rev-parse", "HEAD"]);
  if (gitHead) {
    const gitStatus = gitOutput(rootDir, ["status", "--porcelain", "--untracked-files=all"]);
    metadata.gitHead = gitHead;
    metadata.workingTree = gitStatus === null ? "unknown" : gitStatus ? "dirty" : "clean";
  }
  writeFileSync(
    join(rootDir, ".next", BUILD_METADATA_FILENAME),
    `${JSON.stringify(metadata)}\n`,
    "utf8",
  );
}

function gitOutput(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.trim();
}
