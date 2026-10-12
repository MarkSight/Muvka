import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn(), holder: { db: null as unknown } }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { makeCompilationDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { GET, POST } from "./route";

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const post = (body: unknown, projectId = "p") =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId),
  );
let db: MarkArtLandDb;

describe("delivery/compilations 集合入口", () => {
  beforeEach(() => {
    db = makeCompilationDb().db;
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
  });

  it("他人项目 404", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await GET(new Request("http://x"), ctx("p"))).status).toBe(404);
    expect((await post({ aspect: "9:16", locale: "zh" })).status).toBe(404);
  });

  it("创建合集：preview 状态，缺省 key 由画幅与语言决定；同 key 幂等复用", async () => {
    const created = await post({ aspect: "9:16", locale: "zh" });
    expect(created.status).toBe(201);
    const body = await created.json();
    expect(body.compilation).toMatchObject({
      compilationKey: "series:9:16:zh",
      status: "preview",
      aspectRatio: "9:16",
      locale: "zh",
    });
    const again = await post({ aspect: "9:16", locale: "zh" });
    expect(again.status).toBe(200);
    expect((await again.json()).compilation.id).toBe(body.compilation.id);
  });

  it("key 相同但画幅不同 409；body 非法（未知字段、画幅不在交付范围）400", async () => {
    await post({ aspect: "9:16", locale: "zh", compilationKey: "k" });
    const clash = await post({ aspect: "16:9", locale: "zh", compilationKey: "k" });
    expect(clash.status).toBe(409);
    expect((await clash.json()).error).toBe("already_exists");
    expect((await post({ aspect: "1:1", locale: "zh" })).status).toBe(400);
    expect((await post({ aspect: "9:16", locale: "zh", extra: 1 })).status).toBe(400);
  });

  it("列表只含本项目合集", async () => {
    await post({ aspect: "9:16", locale: "zh" });
    await post({ aspect: "16:9", locale: "zh" });
    const body = await (await GET(new Request("http://x"), ctx("p"))).json();
    expect(body.compilations).toHaveLength(2);
  });
});
