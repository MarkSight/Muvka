import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { middleware } from "./middleware";

describe("middleware", () => {
  it("passes a plain page request through with a CSP header", () => {
    const response = middleware(new NextRequest("http://127.0.0.1:4520/"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  });
});
