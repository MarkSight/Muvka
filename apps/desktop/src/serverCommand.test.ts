import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { packagedServerCommand } from "./serverCommand";

test("packaged server runs the bundled standalone server with the user's data env intact", () => {
  const command = packagedServerCommand({
    resourcesPath: "C:\\Program Files\\MarkArtLand\\resources",
    execPath: "C:\\Program Files\\MarkArtLand\\MarkArtLand.exe",
    port: 4520,
    env: { MARKARTLAND_DATA_DIR: "D:\\MarkArtLandData" },
  });

  assert.equal(command.command, "C:\\Program Files\\MarkArtLand\\MarkArtLand.exe");
  assert.deepEqual(command.args, [
    join("C:\\Program Files\\MarkArtLand\\resources", "web", "apps", "web", "server.js"),
  ]);
  assert.equal(
    command.cwd,
    join("C:\\Program Files\\MarkArtLand\\resources", "web", "apps", "web"),
  );
  assert.equal(command.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(command.env.HOSTNAME, "127.0.0.1");
  assert.equal(command.env.PORT, "4520");
  assert.equal(command.env.MARKARTLAND_DATA_DIR, "D:\\MarkArtLandData");
});
