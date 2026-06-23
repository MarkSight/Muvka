import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  classifyPath,
  countTextLines,
  displayWidth,
  formatSummary,
  summarizeRepository,
} from "./repository-stats.mjs";

test("classifyPath groups tracked project files by maintenance category", () => {
  assert.equal(classifyPath("apps/web/src/page.tsx"), "code");
  assert.equal(classifyPath("scripts/run.cmd"), "code");
  assert.equal(classifyPath("docs/ARCHITECTURE.md"), "document");
  assert.equal(classifyPath("CHANGELOG.md"), "document");
  assert.equal(classifyPath("package.json"), "config");
  assert.equal(classifyPath("pnpm-lock.yaml"), "config");
  assert.equal(classifyPath("apps/web/public/logo.png"), "asset");
  assert.equal(classifyPath("LICENSE"), "other");
});

test("countTextLines counts final-newline files without adding a phantom line", () => {
  assert.deepEqual(countTextLines(Buffer.from("")), { lines: 0, nonEmptyLines: 0 });
  assert.deepEqual(countTextLines(Buffer.from("a\n\nb\n")), { lines: 3, nonEmptyLines: 2 });
  assert.deepEqual(countTextLines(Buffer.from("a\r\nb")), { lines: 2, nonEmptyLines: 2 });
});

test("summarizeRepository counts text lines and keeps binary files out of line totals", () => {
  const files = new Map([
    ["src/app.ts", Buffer.from("one\n\ntwo\n")],
    ["docs/readme.md", Buffer.from("# Title\n\nBody")],
    ["public/icon.png", Buffer.from([0x89, 0x50, 0x00, 0x47])],
  ]);

  const summary = summarizeRepository({
    listTrackedFiles: () => [...files.keys()],
    readFile: (path) => files.get(path),
  });

  assert.deepEqual(summary.categories.code, {
    files: 1,
    textFiles: 1,
    binaryFiles: 0,
    bytes: 9,
    lines: 3,
    nonEmptyLines: 2,
  });
  assert.deepEqual(summary.categories.document, {
    files: 1,
    textFiles: 1,
    binaryFiles: 0,
    bytes: 13,
    lines: 3,
    nonEmptyLines: 2,
  });
  assert.equal(summary.categories.asset.files, 1);
  assert.equal(summary.categories.asset.binaryFiles, 1);
  assert.equal(summary.categories.asset.lines, 0);
  assert.equal(summary.total.files, 3);
  assert.equal(summary.total.lines, 6);
});

test("regression: repo-stats.cmd double-click window stays open（20260623）", () => {
  const script = readFileSync("repo-stats.cmd", "utf8");

  assert.match(script, /set "exitCode=%errorlevel%"/);
  assert.match(script, /\bpause\b/);
  assert.match(script, /exit \/b %exitCode%/);
});

test("regression: byte column stays within the default command window width（20260623）", () => {
  const summary = {
    categories: {
      code: {
        files: 443,
        textFiles: 442,
        binaryFiles: 1,
        bytes: 2_300_428,
        lines: 65_424,
        nonEmptyLines: 60_828,
      },
      document: {
        files: 291,
        textFiles: 291,
        binaryFiles: 0,
        bytes: 3_461_208,
        lines: 62_032,
        nonEmptyLines: 45_943,
      },
      config: {
        files: 38,
        textFiles: 38,
        binaryFiles: 0,
        bytes: 1_358_697,
        lines: 50_278,
        nonEmptyLines: 48_687,
      },
      asset: {
        files: 47,
        textFiles: 0,
        binaryFiles: 47,
        bytes: 22_106_042,
        lines: 0,
        nonEmptyLines: 0,
      },
      other: {
        files: 7,
        textFiles: 4,
        binaryFiles: 3,
        bytes: 2_088_953,
        lines: 64,
        nonEmptyLines: 54,
      },
    },
    total: {
      files: 826,
      textFiles: 775,
      binaryFiles: 51,
      bytes: 31_315_328,
      lines: 177_798,
      nonEmptyLines: 155_512,
    },
  };
  const output = formatSummary(summary);

  for (const line of output.split("\n")) {
    assert.ok(displayWidth(line) <= 80, `line exceeds 80 columns: ${line}`);
  }
  assert.match(output, /总计\s+826\s+775\s+51\s+177,798\s+155,512\s+31,315,328/);
});
