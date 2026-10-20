/** 修订入口只做项目鉴权、输入校验和已有任务owner委托。 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  visible: true,
  enqueue: vi.fn(() => ({
    task: { id: "t", type: "creative_document_generation", state: "pending" },
    reused: false,
  })),
}));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {}, taskCenter: {} }) }));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async () => (h.visible ? { id: "p" } : null),
}));
vi.mock("@/lib/server/creativeDocumentTasks", async (original) => ({
  ...(await original()),
  enqueueCreativeDocumentGeneration: h.enqueue,
}));
import { POST } from "./route";
const call = (json: unknown) =>
  POST(
    new Request("http://localhost/api/projects/p/creative-documents/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(json),
    }),
    { params: Promise.resolve({ projectId: "p" }) },
  );
beforeEach(() => {
  h.visible = true;
  h.enqueue.mockClear();
});
describe("已有分镜修订路由", () => {
  it("合法修订模式委托同一任务owner", async () => {
    expect(
      (await call({ target: "storyboard_table", episodeId: "ep", mode: "repair" })).status,
    ).toBe(200);
    expect(h.enqueue).toHaveBeenCalledWith({}, {}, "p", {
      target: "storyboard_table",
      episodeId: "ep",
      mode: "repair",
    });
  });
  it.each([
    { target: "skeleton", mode: "repair" },
    { target: "storyboard_table", mode: "repair" },
    { target: "storyboard_table", episodeId: "ep", mode: "overwrite" },
  ])("非法模式或缺分集拒绝：%o", async (json) => {
    expect((await call(json)).status).toBe(400);
    expect(h.enqueue).not.toHaveBeenCalled();
  });
  it("不可见项目拒绝且不建任务", async () => {
    h.visible = false;
    expect(
      (await call({ target: "storyboard_table", episodeId: "ep", mode: "repair" })).status,
    ).toBe(404);
    expect(h.enqueue).not.toHaveBeenCalled();
  });
});
