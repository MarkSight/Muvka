import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { resolveAppIconPath } from "./icon";

test("resolves the packaged app asset icon first", () => {
  const appPath = "/app/MarkArtLand.app/Contents/Resources/app.asar";
  const moduleDir = "/app/MarkArtLand.app/Contents/Resources/app.asar/dist";
  const packagedIcon = join(appPath, "assets", "app-icon.png");

  assert.equal(
    resolveAppIconPath({
      appPath,
      moduleDir,
      exists: (path) => path === packagedIcon,
    }),
    packagedIcon,
  );
});

test("falls back to the desktop assets folder when running from dist in development", () => {
  const appPath = "/Applications/Electron.app/Contents/Resources/default_app.asar";
  const moduleDir = "/repo/apps/desktop/dist";
  const devIcon = join(moduleDir, "..", "assets", "app-icon.png");

  assert.equal(
    resolveAppIconPath({
      appPath,
      moduleDir,
      exists: (path) => path === devIcon,
    }),
    devIcon,
  );
});
