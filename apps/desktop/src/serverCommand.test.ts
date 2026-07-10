import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { packagedServerCommand } from "./serverCommand";

test("packaged server runs `next start` from Resources/web with the user's data env intact", () => {
  const command = packagedServerCommand({
    resourcesPath: "C:\\Program Files\\MarkArtLand\\resources",
    execPath: "C:\\Program Files\\MarkArtLand\\MarkArtLand.exe",
    port: 4520,
    env: { MARKARTLAND_DATA_DIR: "D:\\MarkArtLandData" },
  });

  const webDir = join("C:\\Program Files\\MarkArtLand\\resources", "web");
  assert.equal(command.command, "C:\\Program Files\\MarkArtLand\\MarkArtLand.exe");
  // next start，而不是 standalone server.js（standalone 追踪不到 drizzle/skills 数据文件）
  assert.deepEqual(command.args, [
    join(webDir, "node_modules", "next", "dist", "bin", "next"),
    "start",
    "-H",
    "127.0.0.1",
    "-p",
    "4520",
  ]);
  assert.equal(command.cwd, webDir);
  assert.equal(command.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(command.env.MARKARTLAND_DATA_DIR, "D:\\MarkArtLandData");
});
