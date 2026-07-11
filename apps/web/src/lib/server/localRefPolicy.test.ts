import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTrustedLocalFile } from "./localRefPolicy";

describe("trusted local references", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mal-local-ref-"));
    outside = mkdtempSync(join(tmpdir(), "mal-outside-ref-"));
    process.env.MARKARTLAND_DATA_DIR = root;
  });

  afterEach(() => {
    delete process.env.MARKARTLAND_DATA_DIR;
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("accepts a regular file inside Data Root", () => {
    mkdirSync(join(root, "storage", "images"), { recursive: true });
    writeFileSync(join(root, "storage", "images", "ok.png"), "ok");
    expect(resolveTrustedLocalFile("storage/images/ok.png")).toBe(
      realpathSync(join(root, "storage", "images", "ok.png")),
    );
  });

  it("rejects absolute escape, directories, and oversized files", () => {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    mkdirSync(join(root, "storage"), { recursive: true });
    writeFileSync(join(root, "storage", "large.bin"), "large");

    expect(() => resolveTrustedLocalFile(secret)).toThrow("local_ref_outside_data_root");
    expect(() => resolveTrustedLocalFile("storage")).toThrow("local_ref_not_file");
    expect(() => resolveTrustedLocalFile("storage/large.bin", { maxBytes: 1 })).toThrow(
      "local_ref_too_large",
    );
  });

  it("rejects symlink escape when symlinks are creatable", () => {
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "secret");
    mkdirSync(join(root, "storage"), { recursive: true });
    try {
      symlinkSync(secret, join(root, "storage", "escape.txt"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    expect(() => resolveTrustedLocalFile("storage/escape.txt")).toThrow(
      "local_ref_outside_data_root",
    );
  });
});
