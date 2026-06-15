import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dataRoot,
  defaultDataDir,
  isRemoteRef,
  materializeForProvider,
  normalizeStoredRef,
  resolveDataPath,
  toDataRef,
} from "../dataRoot";

describe("data root path helpers", () => {
  let tmp: string;
  let originalDataDir: string | undefined;
  let originalBootstrap: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "mal-data-root-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    originalBootstrap = process.env.MARKARTLAND_BOOTSTRAP_CONFIG;
    delete process.env.MARKARTLAND_DATA_DIR;
    delete process.env.MARKARTLAND_BOOTSTRAP_CONFIG;
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    if (originalBootstrap === undefined) delete process.env.MARKARTLAND_BOOTSTRAP_CONFIG;
    else process.env.MARKARTLAND_BOOTSTRAP_CONFIG = originalBootstrap;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("defaults to the current user's home .markartland directory", () => {
    expect(defaultDataDir()).toBe(join(homedir(), ".markartland"));
  });

  it("uses MARKARTLAND_DATA_DIR before bootstrap config", () => {
    const envRoot = join(tmp, "env-root");
    const bootstrapRoot = join(tmp, "bootstrap-root");
    const bootstrap = join(tmp, "bootstrap.json");
    writeFileSync(bootstrap, JSON.stringify({ version: 1, dataRoot: bootstrapRoot }), "utf8");
    process.env.MARKARTLAND_DATA_DIR = envRoot;
    process.env.MARKARTLAND_BOOTSTRAP_CONFIG = bootstrap;

    expect(dataRoot()).toBe(resolve(envRoot));
  });

  it("reads data root from bootstrap config when env override is absent", () => {
    const bootstrapRoot = join(tmp, "bootstrap-root");
    const bootstrap = join(tmp, "bootstrap.json");
    writeFileSync(bootstrap, JSON.stringify({ version: 1, dataRoot: bootstrapRoot }), "utf8");
    process.env.MARKARTLAND_BOOTSTRAP_CONFIG = bootstrap;

    expect(dataRoot()).toBe(resolve(bootstrapRoot));
  });

  it("stores local Data Root paths as portable POSIX relative references", () => {
    process.env.MARKARTLAND_DATA_DIR = tmp;
    const abs = join(tmp, "storage", "images", "obj_1.png");

    expect(toDataRef(abs)).toBe("storage/images/obj_1.png");
    expect(normalizeStoredRef(abs)).toBe("storage/images/obj_1.png");
    expect(resolveDataPath("storage/images/obj_1.png")).toBe(abs);
    expect(materializeForProvider("storage/images/obj_1.png")).toBe(abs);
  });

  it("keeps remote refs unchanged and rejects path escape attempts", () => {
    process.env.MARKARTLAND_DATA_DIR = tmp;

    expect(isRemoteRef("https://example.test/image.png")).toBe(true);
    expect(normalizeStoredRef("https://example.test/image.png")).toBe(
      "https://example.test/image.png",
    );
    expect(materializeForProvider("https://example.test/image.png")).toBe(
      "https://example.test/image.png",
    );
    expect(() => resolveDataPath("../outside.png")).toThrow(/outside data root/i);
    expect(() => resolveDataPath("C:/outside.png")).toThrow(/absolute/i);
  });

  it("remaps legacy absolute .markartland paths to the current Data Root", () => {
    process.env.MARKARTLAND_DATA_DIR = tmp;
    const legacy = "C:\\Users\\Old\\.markartland\\storage\\videos\\obj_1.mp4";

    expect(normalizeStoredRef(legacy)).toBe("storage/videos/obj_1.mp4");
    expect(materializeForProvider(legacy)).toBe(join(tmp, "storage", "videos", "obj_1.mp4"));
  });
});
