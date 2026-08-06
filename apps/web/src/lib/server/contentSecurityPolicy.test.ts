import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The CSP is emitted by middleware, which cannot be imported here without a
 * Next request context — so this is a source-level tripwire.
 *
 * Two failures it locks down, in opposite directions:
 *  - Shipping `'unsafe-eval'` to users. `'strict-dynamic'` plus a per-request
 *    nonce is the whole point of the policy; an unconditional eval allowance
 *    would quietly give it away.
 *  - Withholding it in dev. Next's dev server evaluates its HMR runtime with
 *    eval; without the allowance React never hydrates and every control on the
 *    page is inert while the page still looks correct.
 */
const MIDDLEWARE = readFileSync(
  fileURLToPath(new URL("../../middleware.ts", import.meta.url)),
  "utf8",
);

describe("content security policy", () => {
  it("keeps the nonce + strict-dynamic script policy", () => {
    const scriptSrc = MIDDLEWARE.split("\n").find((line) => line.includes("script-src"));
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).toContain("nonce-${nonce}");
    // 'unsafe-inline' is intentionally allowed for style-src only.
    expect(scriptSrc).not.toContain("unsafe-inline");
  });

  it("gates the eval allowance on a non-production build", () => {
    const evalLines = MIDDLEWARE.split("\n").filter((line) => line.includes("unsafe-eval"));
    expect(evalLines).toHaveLength(1);
    // The only occurrence must be the NODE_ENV-guarded constant, never a
    // literal inside the script-src template.
    expect(evalLines[0]).toMatch(/process\.env\.NODE_ENV === "production"/);
    expect(MIDDLEWARE).not.toMatch(/script-src[^`\n]*unsafe-eval/);
  });
});
