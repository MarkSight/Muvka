import { join } from "node:path";
import { createDb, runMigrations } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, admin: true }));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: state.db }) }));
vi.mock("@/lib/server/adminGuard", () => ({
  requireSystemAdmin: async () =>
    state.admin ? { ok: true } : { ok: false, response: new Response(null, { status: 403 }) },
}));
vi.mock("@/lib/server/requestSecurity", () => ({
  readJsonBodyOrNull: async (req: Request) => req.json().catch(() => null),
}));

import { GET, PUT } from "./route";

function put(body: unknown) {
  return PUT(
    new Request("http://x/api/settings/video-audio", { method: "PUT", body: JSON.stringify(body) }),
  );
}

describe("/api/settings/video-audio", () => {
  beforeEach(() => {
    const db = createDb(":memory:");
    runMigrations(
      db,
      join(__dirname, "..", "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
    );
    state.db = db;
    state.admin = true;
  });

  it("默认 keep；PUT mute 后 GET 读回 mute；再 PUT keep 恢复", async () => {
    expect(await (await GET()).json()).toEqual({ policy: "keep" });
    expect((await put({ policy: "mute" })).status).toBe(200);
    expect(await (await GET()).json()).toEqual({ policy: "mute" });
    await put({ policy: "keep" });
    expect(await (await GET()).json()).toEqual({ policy: "keep" });
  });

  it("非法取值与多余字段返回 400，且不改变已存策略", async () => {
    await put({ policy: "mute" });
    expect((await put({ policy: "loud" })).status).toBe(400);
    expect((await put({ policy: "keep", extra: 1 })).status).toBe(400);
    expect(await (await GET()).json()).toEqual({ policy: "mute" });
  });

  it("非管理员 403", async () => {
    state.admin = false;
    expect((await GET()).status).toBe(403);
    expect((await put({ policy: "mute" })).status).toBe(403);
  });
});
