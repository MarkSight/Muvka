import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

describe("web security headers", () => {
  it("denies framing and active-content capability by default", async () => {
    const entries = await nextConfig.headers?.();
    const headers = Object.fromEntries(
      (entries?.[0]?.headers ?? []).map((header) => [header.key, header.value]),
    );

    expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(headers["Content-Security-Policy"]).toContain("object-src 'none'");
    expect(headers["Content-Security-Policy"]).toContain("form-action 'self'");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    expect(headers["Permissions-Policy"]).toContain("camera=()");
  });
});
