import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  dataRoot,
  defaultDataDir,
  isRemoteRef,
  materializeForProvider,
  migrateLegacyHomeLayout,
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
    originalDataDir = process.env.MUVKA_DATA_DIR;
    originalBootstrap = process.env.MUVKA_BOOTSTRAP_CONFIG;
    delete process.env.MUVKA_DATA_DIR;
    delete process.env.MUVKA_BOOTSTRAP_CONFIG;
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = originalDataDir;
    if (originalBootstrap === undefined) delete process.env.MUVKA_BOOTSTRAP_CONFIG;
    else process.env.MUVKA_BOOTSTRAP_CONFIG = originalBootstrap;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("defaults to the current user's home .muvka directory", () => {
    expect(defaultDataDir()).toBe(join(homedir(), ".muvka"));
  });

  it("uses MUVKA_DATA_DIR before bootstrap config", () => {
    const envRoot = join(tmp, "env-root");
    const bootstrapRoot = join(tmp, "bootstrap-root");
    const bootstrap = join(tmp, "bootstrap.json");
    writeFileSync(bootstrap, JSON.stringify({ version: 1, dataRoot: bootstrapRoot }), "utf8");
    process.env.MUVKA_DATA_DIR = envRoot;
    process.env.MUVKA_BOOTSTRAP_CONFIG = bootstrap;

    expect(dataRoot()).toBe(resolve(envRoot));
  });

  it("reads data root from bootstrap config when env override is absent", () => {
    const bootstrapRoot = join(tmp, "bootstrap-root");
    const bootstrap = join(tmp, "bootstrap.json");
    writeFileSync(bootstrap, JSON.stringify({ version: 1, dataRoot: bootstrapRoot }), "utf8");
    process.env.MUVKA_BOOTSTRAP_CONFIG = bootstrap;

    expect(dataRoot()).toBe(resolve(bootstrapRoot));
  });

  it("stores local Data Root paths as portable POSIX relative references", () => {
    process.env.MUVKA_DATA_DIR = tmp;
    const abs = join(tmp, "storage", "images", "obj_1.png");

    expect(toDataRef(abs)).toBe("storage/images/obj_1.png");
    expect(normalizeStoredRef(abs)).toBe("storage/images/obj_1.png");
    expect(resolveDataPath("storage/images/obj_1.png")).toBe(abs);
    expect(materializeForProvider("storage/images/obj_1.png")).toBe(abs);
  });

  it("keeps remote refs unchanged and rejects path escape attempts", () => {
    process.env.MUVKA_DATA_DIR = tmp;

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
    process.env.MUVKA_DATA_DIR = tmp;
    const legacy = "C:\\Users\\Old\\.markartland\\storage\\videos\\obj_1.mp4";

    expect(normalizeStoredRef(legacy)).toBe("storage/videos/obj_1.mp4");
    expect(materializeForProvider(legacy)).toBe(join(tmp, "storage", "videos", "obj_1.mp4"));
  });

  it("remaps absolute .muvka paths after the Data Root moves", () => {
    process.env.MUVKA_DATA_DIR = tmp;
    const previous = "C:\\Users\\Old\\.muvka\\storage\\videos\\obj_2.mp4";

    expect(normalizeStoredRef(previous)).toBe("storage/videos/obj_2.mp4");
  });

  it("moves the legacy home directory and rewrites a bootstrap pointing at it", () => {
    const home = join(tmp, "home");
    const legacyDir = join(home, ".markartland");
    const dataDir = join(home, ".muvka");
    mkdirSync(join(legacyDir, "storage"), { recursive: true });
    writeFileSync(
      join(home, ".markartland-bootstrap.json"),
      JSON.stringify({ version: 1, dataRoot: legacyDir }),
      "utf8",
    );

    migrateLegacyHomeLayout(home);

    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(dataDir)).toBe(true);
    const bootstrap = JSON.parse(readFileSync(join(home, ".muvka-bootstrap.json"), "utf8")) as {
      dataRoot: string;
    };
    expect(resolve(bootstrap.dataRoot)).toBe(resolve(dataDir));
    expect(existsSync(join(home, ".markartland-bootstrap.json"))).toBe(false);
  });

  it("keeps an existing bootstrap file and does not move the directory again", () => {
    const home = join(tmp, "home");
    mkdirSync(join(home, ".markartland"), { recursive: true });
    mkdirSync(join(home, ".muvka"), { recursive: true });
    writeFileSync(
      join(home, ".muvka-bootstrap.json"),
      JSON.stringify({ version: 1, dataRoot: join(home, "custom") }),
      "utf8",
    );

    migrateLegacyHomeLayout(home);

    expect(existsSync(join(home, ".markartland"))).toBe(true);
    expect(existsSync(join(home, ".muvka"))).toBe(true);
  });
});
