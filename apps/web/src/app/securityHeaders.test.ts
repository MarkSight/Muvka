import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

describe("web security headers", () => {
  it("denies framing and active-content capability by default", async () => {
    const entries = await nextConfig.headers?.();
    const headers = Object.fromEntries(
      (entries?.[0]?.headers ?? []).map((header) => [header.key, header.value]),
    );

    // CSP is now emitted per-request by middleware.ts (nonce-based);
    // static config retains only nonce-independent headers.
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    expect(headers["Permissions-Policy"]).toContain("camera=()");
  });
});
