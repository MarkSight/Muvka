import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { newId, now } from "../id.js";

describe("newId", () => {
  it("returns prefix + underscore + 20 hex chars", () => {
    const id = newId("ast");
    expect(id).toMatch(/^ast_[0-9a-f]{20}$/);
  });

  it("produces unique ids across calls", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newId("x")));
    expect(ids.size).toBe(50);
  });
});

describe("now", () => {
  it("returns a positive integer close to Date.now()", () => {
    const before = Date.now();
    const result = now();
    const after = Date.now();
    expect(result).toBeGreaterThanOrEqual(before);
    expect(result).toBeLessThanOrEqual(after);
  });
});

describe("id module must stay client-bundle safe (regression: Windows build failed on node:crypto in client bundle, 2026-07-07)", () => {
  it("does not import any node: scheme module", () => {
    const idPath = fileURLToPath(new URL("../id.ts", import.meta.url));
    const source = readFileSync(idPath, "utf8");
    expect(source).not.toMatch(/^\s*import\s.*from\s+["']node:/m);
  });
});
