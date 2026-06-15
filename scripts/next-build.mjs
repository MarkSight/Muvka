import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = {
  ...process.env,
  MARKARTLAND_DATA_DIR:
    process.env.MARKARTLAND_DATA_DIR || join(tmpdir(), "markartland-next-build-data"),
};

const result = spawnSync("next", ["build"], {
  env,
  shell: process.platform === "win32",
  stdio: "inherit",
});

process.exit(result.status ?? 1);
