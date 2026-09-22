import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: "project-1" })),
  estimateTaskDuration: vi.fn(() => ({ source: "insufficient_data" as const })),
  serverContext: vi.fn(() => ({ db: {} })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/taskDurationEstimate", () => ({
  estimateTaskDuration: mocks.estimateTaskDuration,
}));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));

import { GET } from "./route";

const ctx = { params: Promise.resolve({ projectId: "project-1" }) };

describe("duration estimate route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects unknown task types at the HTTP boundary", async () => {
    const response = await GET(new Request("http://localhost?type=unknown"), ctx);
    expect(response.status).toBe(400);
    // D-015: the enum failure on a bare query value lands in formErrors.
    const body = (await response.json()) as {
      error: string;
      fields: { formErrors: string[]; fieldErrors: Record<string, string[]> };
    };
    expect(body.error).toBe("invalid_input");
    expect(body.fields.formErrors.join(" ")).toContain("Invalid enum value");
    expect(mocks.estimateTaskDuration).not.toHaveBeenCalled();
  });

  it("returns the explicit insufficient-data estimate", async () => {
    mocks.estimateTaskDuration.mockReturnValue({ source: "insufficient_data" });
    const response = await GET(new Request("http://localhost?type=video_generation"), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ estimate: { source: "insufficient_data" } });
    expect(mocks.estimateTaskDuration).toHaveBeenCalledWith(
      mocks.serverContext.mock.results[0]?.value.db,
      "project-1",
      "video_generation",
    );
  });

  it("protects projects before reading the estimate", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost?type=video_generation"), ctx);
    expect(response.status).toBe(404);
    expect(mocks.serverContext).not.toHaveBeenCalled();
  });
});
