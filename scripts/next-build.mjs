import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUILD_ID_TIMEOUT_MS = 120_000;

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
}

function waitForBuildId() {
  const buildId = join(process.cwd(), ".next", "BUILD_ID");
  const deadline = Date.now() + BUILD_ID_TIMEOUT_MS;
  while (!existsSync(buildId) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return existsSync(buildId);
}
