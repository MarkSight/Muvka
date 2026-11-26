/**
 * `/api/settings/automation` 的授权、输入校验与合并语义。
 *
 * 真实 SQLite（`:memory:`）+ 真实路由与策略读写 owner；只打桩登录态与进程级 context。
 * 断言：未登录 401；默认（测试环境钉在 review）不是自动生产；PUT 局部补丁不重置其它门；
 * 非法 mode / 未知键 400。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
runMigrations(db);

const { GET, PUT } = await import("./route");

function put(body: unknown) {
  return new Request("http://localhost/api/settings/automation", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.currentUserId.mockReset();
  db.$client.prepare("DELETE FROM settings WHERE key = 'automation_policy'").run();
});
afterEach(() => vi.unstubAllEnvs());

describe("/api/settings/automation", () => {
  it("未登录时 GET/PUT 都是 401", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await PUT(put({ mode: "auto" }))).status).toBe(401);
  });

  it("默认返回逐项人工确认（测试环境默认）且可切到自动生产", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const before = await (await GET()).json();
    expect(before.active).toBe(false);
    expect(before.policy.mode).toBe("review");

    const updated = await PUT(put({ mode: "auto" }));
    expect(updated.status).toBe(200);
    const body = await updated.json();
    expect(body.active).toBe(true);
    expect(body.policy.mode).toBe("auto");

    const after = await (await GET()).json();
    expect(after.active).toBe(true);
    expect(after.policy.gates.candidateAdoption).toBe("auto");
  });

  it("逐门补丁与总开关互不覆盖", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    await PUT(put({ mode: "auto", gates: { deliveryReview: "manual" } }));
    const body = await (await GET()).json();
    expect(body.policy.mode).toBe("auto");
    expect(body.policy.gates.deliveryReview).toBe("manual");
    expect(body.policy.gates.continuityAck).toBe("auto");

    await PUT(put({ gates: { deliveryReview: "auto" } }));
    expect((await (await GET()).json()).policy.gates.deliveryReview).toBe("auto");
  });

  it("非法 mode 与未知键返回 400", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect((await PUT(put({ mode: "sometimes" }))).status).toBe(400);
    expect((await PUT(put({ unexpected: true }))).status).toBe(400);
    expect(
      (await PUT(put({ gates: { candidateAdoption: "auto", unknownGate: "auto" } }))).status,
    ).toBe(400);
  });
});
