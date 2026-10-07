import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// 原生 <dialog> 常渲染在 `space-y-*` / `space-x-*` 父级下，父级的
// `.space-y-6 > :not([hidden]) ~ :not([hidden])` 特异性高于 `.m-0`，
// 会给遮罩加上 margin-top 而露出顶部未压暗的一条。所以 `m-0` 必须写成 `!m-0`。
const SRC_ROOT = join(__dirname, "..");

function collectTsx(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === ".next") continue;
      collectTsx(full, out);
    } else if (name.endsWith(".tsx") && !name.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("dialog margin guard", () => {
  it("every <dialog> className carrying m-0 uses the important form !m-0", () => {
    const offenders: string[] = [];
    let dialogsWithMargin = 0;
    for (const file of collectTsx(SRC_ROOT)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /<dialog\b[^>]*?className=(?:"([^"]*)"|\{`([^`]*)`\})/gs,
      )) {
        const classes = (match[1] ?? match[2] ?? "").split(/\s+/);
        if (!classes.includes("m-0") && !classes.includes("!m-0")) continue;
        dialogsWithMargin += 1;
        if (classes.includes("m-0")) offenders.push(file.replace(SRC_ROOT, "src"));
      }
    }
    expect(dialogsWithMargin).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
