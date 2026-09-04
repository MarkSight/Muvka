import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { middlewareForEdition } from "./middleware";

describe("trial middleware", () => {
  it("keeps non-trial builds unrestricted after the trial deadline", async () => {
    const response = middlewareForEdition(
      new NextRequest("http://127.0.0.1:4520/"),
      "development",
      new Date(2026, 9, 1),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
  });

  it("rejects both API and page requests in an expired trial build", async () => {
    const now = new Date(2026, 9, 1);
    const api = middlewareForEdition(
      new NextRequest("http://127.0.0.1:4520/api/runtime/health"),
      "trial",
      now,
    );
    expect(api.status).toBe(403);
    await expect(api.json()).resolves.toEqual({ error: "TRIAL_EXPIRED" });

    const page = middlewareForEdition(new NextRequest("http://127.0.0.1:4520/"), "trial", now);
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("试用期已结束");
  });
});
