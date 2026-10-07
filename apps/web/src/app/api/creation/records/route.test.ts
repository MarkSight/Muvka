import { describe, expect, it, vi } from "vitest";

/*
 * 我的空间 · 记录：跨会话、仅私人空间、按状态/关键字筛选、稳定游标、已删会话不出现。
 * 真实 SQLite (:memory:) + 真实命令；只替换会话 cookie 守卫。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, comfyApiFiles, generationRequests, users } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { createCreationThread, softDeleteCreationThread } = await import(
  "@/lib/server/dataObjects/creationThreadCommands"
);
const { createGenerationRequest } = await import(
  "@/lib/server/dataObjects/generationRequestCommands"
);
// 夹具用完整注册表（与生产提交路由同一份）：configA 文生图退役后，这里模拟的
// 仍是它退役前冻结的旧请求。
const { CREATION_GENERATION_PROFILE_REGISTRY } = await import(
  "@/lib/server/creationGenerationRegistry"
);
const { COMFYUI_LOCAL_WORKFLOW_IDS } = await import("@markartland/providers");
const { eq } = await import("drizzle-orm");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
// D-004：提交会冻结钉住的 ComfyUI workflow 行，所以夹具里得先有这条 workflow。
db.insert(comfyApiFiles)
  .values({
    id: COMFYUI_LOCAL_WORKFLOW_IDS.image,
    name: "image",
    kind: "image",
    json: JSON.stringify({ "1": { class_type: "SaveImage", inputs: {} } }),
    status: "ready",
    createdAt: 1,
  })
  .run();

function thread(userId: string, title: string): string {
  const created = createCreationThread(db, { userId, selection: { kind: "private" }, title });
  if (!created.ok) throw new Error("thread setup failed");
  return created.value.id;
}

/** 造一条生成记录；`seq` 递增保证每个用例的 `clientRequestId` 不撞幂等键。 */
let seq = 0;
function record(userId: string, threadId: string, prompt: string, state?: string): string {
  seq += 1;
  const outcome = createGenerationRequest(db, {
    userId,
    threadId,
    clientRequestId: `rec-${seq}`,
    recipe: {
      modality: "image",
      mode: "text",
      prompt: { text: prompt },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
      output: { image: { count: 1, aspect: "9:16", resolution: "2K", format: "png" } },
    },
    capabilityProfiles: CREATION_GENERATION_PROFILE_REGISTRY,
    availability: [{ providerId: "comfyui", state: "connected" }],
  });
  if (!outcome.ok) throw new Error(`record setup failed: ${JSON.stringify(outcome)}`);
  if (state) {
    db.update(generationRequests)
      .set({ state })
      .where(eq(generationRequests.id, outcome.requestId))
      .run();
  }
  return outcome.requestId;
}

/** 以指定登录态请求列表接口；`query` 直接拼在 URL 上（含 `?`）。 */
async function list(userId: string, query = "") {
  mocks.currentUserId.mockResolvedValue(userId);
  const response = await GET(new Request(`http://localhost/api/creation/records${query}`));
  return {
    status: response.status,
    body: (await response.json()) as {
      items: { id: string; threadId: string; threadTitle: string; state: string }[];
      nextCursor: string | null;
    },
  };
}

// 模块级夹具，所有用例共享（库只在加载时建一次）：
// usr_1 有两条线程、三条记录（前两条带终态），另有一条线程的记录被软删，usr_2 有一条记录。
// 插入顺序决定列表的「最新在前」顺序：c（霓虹招牌）→ b（海浪拍岸）→ a（少女回眸）。
const rain = thread("usr_1", "雨夜街头");
const sea = thread("usr_1", "海边日落");
const gone = thread("usr_1", "已删除");
const a = record("usr_1", rain, "少女回眸", "succeeded");
const b = record("usr_1", sea, "海浪拍岸", "failed");
const c = record("usr_1", rain, "霓虹招牌");
record("usr_1", gone, "不该出现");
softDeleteCreationThread(db, "usr_1", gone);
record("usr_2", thread("usr_2", "别人的"), "别人的记录");

describe("GET /api/creation/records", () => {
  it("rejects anonymous callers", async () => {
    expect((await list("")).status).toBe(401);
  });

  it("lists the caller's private generations across sessions, newest first", async () => {
    const { status, body } = await list("usr_1");
    expect(status).toBe(200);
    expect(body.items.map((item) => item.id)).toEqual([c, b, a]);
    expect(body.items[0]).toMatchObject({ threadId: rain, threadTitle: "雨夜街头" });
  });

  it("filters by status and by prompt/session keywords", async () => {
    // `q` 是百分号编码的中文：`%E9%9C%93%E8%99%B9` = 霓虹（命中记录 c 的 prompt），
    // `%E6%B5%B7%E8%BE%B9` = 海边（命中线程标题「海边日落」）。
    expect((await list("usr_1", "?status=failed")).body.items.map((i) => i.id)).toEqual([b]);
    expect((await list("usr_1", "?status=succeeded")).body.items.map((i) => i.id)).toEqual([a]);
    expect((await list("usr_1", "?q=%E9%9C%93%E8%99%B9")).body.items.map((i) => i.id)).toEqual([c]);
    expect(
      (await list("usr_1", "?q=%E6%B5%B7%E8%BE%B9")).body.items.map((i) => i.threadTitle),
    ).toEqual(["海边日落"]);
  });

  it("pages with a stable cursor", async () => {
    // 第一页取 2 条（c、b）并回一个游标；第二页顺着游标只应拿到剩下的 a，且游标归 null。
    const first = await list("usr_1", "?limit=2");
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).not.toBeNull();
    const second = await list(
      "usr_1",
      `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor ?? "")}`,
    );
    expect(second.body.items.map((item) => item.id)).toEqual([a]);
    expect(second.body.nextCursor).toBeNull();
  });

  it("never shows another user's records", async () => {
    const other = await list("usr_2");
    expect(other.body.items.map((item) => item.threadTitle)).toEqual(["别人的"]);
  });
});
