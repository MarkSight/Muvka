/**
 * 任务时长估算路由的边界测试：入参枚举、数据不足时的显式回答、项目守卫的先后顺序。
 *
 * 三个依赖全部打桩——本用例只关心 HTTP 边界的形状与调用顺序，估算算法本身由
 * `taskDurationEstimate` 自己的测试覆盖。`db` 给空对象是因为这层只把它当不透明句柄往下传。
 */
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
    // D-015：裸 query 值上的枚举校验失败落在 `formErrors`，而不是某个字段名下。
    const body = (await response.json()) as {
      error: string;
      fields: { formErrors: string[]; fieldErrors: Record<string, string[]> };
    };
    expect(body.error).toBe("invalid_input");
    // 断言「枚举值被拒」这件事本身，不锁定 zod 的默认文案（zod 4 已从 "Invalid enum value"
    // 改为 "Invalid option: expected one of …"）。
    expect(body.fields.formErrors.join(" ")).toMatch(/Invalid (enum value|option)/);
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
    // 顺序断言：项目不可见时连 `serverContext()` 都不该碰，更不该去算估算。
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost?type=video_generation"), ctx);
    expect(response.status).toBe(404);
    expect(mocks.serverContext).not.toHaveBeenCalled();
  });
});
