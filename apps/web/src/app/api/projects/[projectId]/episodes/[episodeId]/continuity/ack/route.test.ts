/**
 * ack 路由的适配层验收：鉴权、审计不可用拒绝、命令失败码到 HTTP 状态的映射。
 * 领域逻辑在 `continuityCommands`/`continuityAudit` 各自的测试里，这里只 mock。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  audit: null as { status: string; items: unknown[] } | null,
  writeResult: null as
    | { ok: true; value: unknown; reused?: boolean }
    | { ok: false; code: string; message: string }
    | null,
}));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => true) }));
vi.mock("@/lib/server/continuityAudit", () => ({
  auditEpisodeContinuity: vi.fn(() => {
    if (!mocks.audit) throw new Error("audit fixture not set");
    return mocks.audit;
  }),
  fingerprintContinuityAudit: vi.fn(() => "fp_test"),
}));
vi.mock("@/lib/server/dataObjects/continuityCommands", () => ({
  writeEpisodeContinuityAck: vi.fn(() => {
    if (!mocks.writeResult) throw new Error("write fixture not set");
    return mocks.writeResult;
  }),
}));

import { POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "prj_1", episodeId: "ep_1" }) };

describe("POST episodes/[episodeId]/continuity/ack", () => {
  beforeEach(() => {
    mocks.audit = { status: "warning", items: [] };
    mocks.writeResult = {
      ok: true,
      value: { fingerprint: "fp_test", enforcement: "warn", confirmedAt: 1 },
    };
  });

  it("审计不可用时拒绝写（409 continuity_unavailable）", async () => {
    mocks.audit = { status: "unavailable", items: [] };
    const response = await POST(new Request("http://local.test", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "continuity_unavailable" });
  });

  it("确认成功返回 ack 与 reused 标记", async () => {
    mocks.writeResult = {
      ok: true,
      value: { fingerprint: "fp_test", enforcement: "warn", confirmedAt: 1 },
      reused: true,
    };
    const response = await POST(new Request("http://local.test", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ack: { fingerprint: "fp_test" }, reused: true });
  });

  it("命令层失败码按固定映射翻成 HTTP 状态（not_found → 404）", async () => {
    mocks.writeResult = { ok: false, code: "not_found", message: "Script episode not found" };
    const response = await POST(new Request("http://local.test", { method: "POST" }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "not_found" });
  });
});
