/**
 * 术语替换路由：zod 负例、他人项目 404、`confirmation_required`、409 / 422 映射与撤销往返。
 */
import { type MuvkaDb, assets, versionSnapshots } from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { POST as UNDO } from "./[batchId]/undo/route";
import { POST as PREVIEW } from "./preview/route";
import { GET, POST } from "./route";

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const undoCtx = (projectId: string, batchId: string) => ({
  params: Promise.resolve({ projectId, batchId }),
});
const json = (body: unknown) =>
  new Request("http://x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let db: MuvkaDb;

async function preview(projectId: string, body: unknown) {
  return PREVIEW(json(body), ctx(projectId));
}

/** 预览 → 取整个资产对象的全选 → 组装应用请求体。 */
async function selectionsFor(find: string) {
  const response = await preview("prj_1", { find, options: { caseSensitive: true } });
  const { items } = (await response.json()) as {
    items: Array<{
      objectKind: string;
      objectId: string;
      sourceHash: string;
      fields: Array<{ ref: unknown }>;
    }>;
  };
  return items.map((item) => ({
    objectKind: item.objectKind,
    objectId: item.objectId,
    sourceHash: item.sourceHash,
    fields: item.fields.map((field) => ({ ref: field.ref, matchIndexes: "all" })),
  }));
}

describe("text-replacements routes (D-617)", () => {
  beforeEach(() => {
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
  });

  it("returns 404 for another user's project on every route", async () => {
    expect((await preview("prj_2", { find: "林晚" })).status).toBe(404);
    expect((await POST(json({}), ctx("prj_2"))).status).toBe(404);
    expect((await GET(new Request("http://x"), ctx("prj_2"))).status).toBe(404);
    expect((await UNDO(json({}), undoCtx("prj_2", "trb_1"))).status).toBe(404);
  });

  it("rejects malformed bodies with 400 invalid_input (strict, bounds, unknown group)", async () => {
    for (const body of [
      {},
      { find: "" },
      { find: "x".repeat(201) },
      { find: "林晚", extra: 1 },
      { find: "林晚", options: { groups: ["nope"] } },
      { find: "林晚", options: { unknown: true } },
    ]) {
      const response = await preview("prj_1", body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
    const apply = await POST(
      json({ find: "林晚", replace: "x", selections: [{ objectKind: "asset" }] }),
      ctx("prj_1"),
    );
    expect(apply.status).toBe(400);
    expect((await apply.json()).error).toBe("invalid_input");
  });

  it("maps replace_noop to 422 on preview and apply", async () => {
    const preview422 = await preview("prj_1", { find: "林晚", replace: "林晚" });
    expect(preview422.status).toBe(422);
    expect((await preview422.json()).error).toBe("replace_noop");
    const selections = await selectionsFor("林晚");
    const apply = await POST(
      json({ find: "林晚", replace: "林晚", selections, confirmDestructive: true }),
      ctx("prj_1"),
    );
    expect(apply.status).toBe(422);
    expect((await apply.json()).error).toBe("replace_noop");
  });

  it("requires confirmDestructive: true for apply and undo", async () => {
    const selections = await selectionsFor("林晚");
    const apply = await POST(json({ find: "林晚", replace: "苏晚", selections }), ctx("prj_1"));
    expect(apply.status).toBe(400);
    expect((await apply.json()).error).toBe("confirmation_required");
    expect(db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.name).toBe("林晚");
    const undo = await UNDO(json({}), undoCtx("prj_1", "trb_1"));
    expect(undo.status).toBe(400);
    expect((await undo.json()).error).toBe("confirmation_required");
  });

  it("applies, lists, undoes and reports 409 for a stale selection and a second undo", async () => {
    const selections = await selectionsFor("林晚");
    expect(selections.length).toBeGreaterThan(0);

    const applied = await POST(
      json({ find: "林晚", replace: "苏晚", selections, confirmDestructive: true }),
      ctx("prj_1"),
    );
    expect(applied.status).toBe(200);
    const result = await applied.json();
    expect(result).toMatchObject({ objects: 1, matches: 1 });
    expect(db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.name).toBe("苏晚");

    // 选择已过期（内容已被这次替换改掉）→ 409
    const stale = await POST(
      json({ find: "林晚", replace: "周晚", selections, confirmDestructive: true }),
      ctx("prj_1"),
    );
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe("replace_source_changed");

    const listed = await (await GET(new Request("http://x"), ctx("prj_1"))).json();
    expect(listed.batches[0]).toMatchObject({ batchId: result.batchId, status: "applied" });

    // 项目隔离：prj_3 看不到 prj_1 的批次
    expect((await (await GET(new Request("http://x"), ctx("prj_3"))).json()).batches).toEqual([]);
    expect(
      (await UNDO(json({ confirmDestructive: true }), undoCtx("prj_3", result.batchId))).status,
    ).toBe(404);

    const undone = await UNDO(json({ confirmDestructive: true }), undoCtx("prj_1", result.batchId));
    expect(undone.status).toBe(200);
    expect(await undone.json()).toEqual({ restored: { objects: 1 } });
    expect(db.select().from(assets).where(eq(assets.id, "ast_lin")).get()?.name).toBe("林晚");

    const again = await UNDO(json({ confirmDestructive: true }), undoCtx("prj_1", result.batchId));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toBe("replace_already_undone");
    expect(
      db.select().from(versionSnapshots).where(eq(versionSnapshots.objectId, result.batchId)).all(),
    ).toHaveLength(2);
  });

  it("maps an undo conflict to 409 with the conflicting objects", async () => {
    const selections = await selectionsFor("林晚");
    const applied = await (
      await POST(
        json({ find: "林晚", replace: "苏晚", selections, confirmDestructive: true }),
        ctx("prj_1"),
      )
    ).json();
    db.update(assets).set({ name: "苏晚二号" }).where(eq(assets.id, "ast_lin")).run();
    const undo = await UNDO(json({ confirmDestructive: true }), undoCtx("prj_1", applied.batchId));
    expect(undo.status).toBe(409);
    const body = await undo.json();
    expect(body.error).toBe("replace_undo_conflict");
    expect(body.details.conflicts[0]).toMatchObject({
      objectId: "ast_lin",
      reason: "target_modified",
    });
  });
});
