/**
 * 自动修复路由的适配层验收：鉴权、strict 布尔确认、计划/执行失败码到 HTTP 状态的映射。
 * 计划与执行逻辑在 `continuityAutoRepair` 自己的测试里，这里只 mock。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  planResult: null as
    | { ok: true; value: unknown }
    | { ok: false; code: string; message: string }
    | null,
  executeResult: null as
    | { ok: true; value: unknown }
    | { ok: false; code: string; message: string }
    | null,
}));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => true) }));
vi.mock("@/lib/server/dataObjects/continuityAutoRepair", () => ({
  planContinuityAutoRepair: vi.fn(() => {
    if (!mocks.planResult) throw new Error("plan fixture not set");
    return mocks.planResult;
  }),
  executeContinuityAutoRepair: vi.fn(() => {
    if (!mocks.executeResult) throw new Error("execute fixture not set");
    return mocks.executeResult;
  }),
}));

import { GET, POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "prj_1", episodeId: "ep_1" }) };

function post(body: unknown): Request {
  return new Request("http://local.test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("episodes/[episodeId]/continuity/auto-repair", () => {
  beforeEach(() => {
    mocks.planResult = {
      ok: true,
      value: { freeActions: [], generationActions: [], manualItems: [] },
    };
    mocks.executeResult = { ok: true, value: { freeActionResults: [], failures: [], ack: null } };
  });

  it("GET 返回计划", async () => {
    const response = await GET(new Request("http://local.test"), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ plan: { manualItems: [] } });
  });

  it("POST 缺 confirmed / 字符串 confirmed 都 400，不执行任何修复", async () => {
    for (const body of [{}, { confirmed: "true" }, { confirmed: false }]) {
      const response = await POST(post(body), ctx);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_input" });
    }
  });

  it("POST 显式 true 执行并返回 execution", async () => {
    const response = await POST(post({ confirmed: true }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ execution: { failures: [] } });
  });

  it("审计不可用时计划与执行都 409 continuity_unavailable", async () => {
    mocks.planResult = { ok: false, code: "continuity_unavailable", message: "unavailable" };
    mocks.executeResult = { ok: false, code: "continuity_unavailable", message: "unavailable" };
    const planResponse = await GET(new Request("http://local.test"), ctx);
    expect(planResponse.status).toBe(409);
    const executeResponse = await POST(post({ confirmed: true }), ctx);
    expect(executeResponse.status).toBe(409);
  });
});
