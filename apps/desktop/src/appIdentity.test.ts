import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import {
  DESKTOP_APP_NAME,
  configureDesktopAppIdentity,
  desktopUserDataPath,
} from "./appIdentity";

test("desktop shell uses a stable product identity for persisted session data", () => {
  const calls: Array<[string, string]> = [];
  const appData = join("/Users/example/Library/Application Support");

  configureDesktopAppIdentity({
    getPath: (name) => {
      assert.equal(name, "appData");
      return appData;
    },
    setName: (name) => calls.push(["setName", name]),
    setPath: (name, path) => calls.push([`setPath:${name}`, path]),
  });

  assert.deepEqual(calls, [
    ["setName", DESKTOP_APP_NAME],
    ["setPath:userData", join(appData, DESKTOP_APP_NAME)],
  ]);
});

test("desktop userData path is derived from the OS app data root", () => {
  assert.equal(
    desktopUserDataPath("/Users/example/Library/Application Support"),
    join("/Users/example/Library/Application Support", "MarkArtLand"),
  );
});
