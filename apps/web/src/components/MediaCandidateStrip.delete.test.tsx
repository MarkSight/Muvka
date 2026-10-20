import { api } from "@/lib/api";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
/** 删除交互使用真实确认框与查询客户端，只替换 HTTP 和媒体渲染边界。 */
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MediaCandidate, MediaCandidateStrip } from "./MediaCandidateStrip";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("./MediaPreview", () => ({
  MediaPreview: ({ onClick }: { onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      preview
    </button>
  ),
}));
const candidate: MediaCandidate = {
  id: "c1",
  targetKind: "asset",
  targetId: "a1",
  mediaKind: "image",
  state: "succeeded",
  filePath: "storage/one.png",
  selected: true,
};

/** 保留真实语言 Provider，验证语言恢复后的可见文案。 */
function setup(candidates = [candidate], kind: "image" | "audio" | "video" = "image") {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const onSelect = vi.fn();
  const onPreview = vi.fn();
  const ui = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <MediaCandidateStrip
          projectId="p1"
          candidates={candidates}
          kind={kind}
          ratio="16:9"
          onSelect={onSelect}
          onPreview={onPreview}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...ui, invalidate, onSelect, onPreview };
}
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

describe("候选图片删除交互", () => {
  it.each([
    ["en", "Delete image", "Cancel"],
    ["zh", "删除图片", "取消"],
    ["ja", "画像を削除", "キャンセル"],
  ])("%s保留唯一已采用图片的删除入口，取消不请求", async (locale, label, cancel) => {
    localStorage.setItem("mal_locale", locale);
    const ui = setup();
    fireEvent.click(await ui.findByRole("button", { name: label }));
    fireEvent.click(
      within(ui.getByRole("dialog", { name: label })).getByText(cancel, { selector: "button" }),
    );
    expect(api).not.toHaveBeenCalled();
    expect(ui.onSelect).not.toHaveBeenCalled();
  });

  it("确认删除已采用图片发送明确确认并刷新项目查询", async () => {
    vi.mocked(api).mockResolvedValue({ deleted: true });
    const ui = setup();
    fireEvent.click(ui.getByRole("button", { name: "Delete image" }));
    const dialog = ui.getByRole("dialog");
    expect(dialog.textContent).toContain("current image");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete image" }));
    await waitFor(() => expect(ui.invalidate).toHaveBeenCalled());
    expect(api).toHaveBeenCalledExactlyOnceWith("/api/projects/p1/media-candidates/c1", {
      method: "DELETE",
      json: { confirmed: true },
    });
    const filter = ui.invalidate.mock.calls[0]?.[0];
    expect(filter?.predicate?.({ queryKey: ["assets", "p1"] } as never)).toBe(true);
    expect(filter?.predicate?.({ queryKey: ["assets", "p2"] } as never)).toBe(false);
  });

  it("请求失败保留候选、显示错误并允许重试", async () => {
    vi.mocked(api).mockRejectedValue(new Error("network"));
    const ui = setup();
    fireEvent.click(ui.getByRole("button", { name: "Delete image" }));
    fireEvent.click(within(ui.getByRole("dialog")).getByRole("button", { name: "Delete image" }));
    expect((await ui.findByRole("alert")).textContent).toBe(
      "Could not delete the image. Please try again.",
    );
    expect(ui.invalidate).not.toHaveBeenCalled();
    expect(ui.getByRole("button", { name: "Delete image" }).hasAttribute("disabled")).toBe(false);
  });

  it("删除在途禁用入口，不触发采用或预览", async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(api).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const ui = setup();
    fireEvent.click(ui.getByRole("button", { name: "Delete image" }));
    fireEvent.click(within(ui.getByRole("dialog")).getByRole("button", { name: "Delete image" }));
    await waitFor(() =>
      expect(ui.getByRole("button", { name: "Delete image" }).hasAttribute("disabled")).toBe(true),
    );
    expect(ui.onSelect).not.toHaveBeenCalled();
    expect(ui.onPreview).not.toHaveBeenCalled();
    finish({ deleted: true });
    await waitFor(() => expect(ui.invalidate).toHaveBeenCalled());
  });

  it("保留预览和采用；生成中、音频、视频没有图片删除入口", () => {
    const ui = setup([
      { ...candidate, selected: false },
      { ...candidate, id: "c2", state: "generating", selected: false },
    ]);
    const preview = ui.getAllByRole("button", { name: "preview" })[0];
    if (preview) fireEvent.click(preview);
    expect(ui.onPreview).toHaveBeenCalledWith(expect.objectContaining({ id: "c1" }));
    fireEvent.click(ui.getByRole("button", { name: "Adopt" }));
    expect(ui.onSelect).toHaveBeenCalledWith("c1");
    expect(ui.getAllByRole("button", { name: "Delete image" })).toHaveLength(1);
    cleanup();
    for (const kind of ["audio", "video"] as const) {
      const other = setup([candidate, { ...candidate, id: "c2" }], kind);
      expect(other.queryByRole("button", { name: "Delete image" })).toBeNull();
      cleanup();
    }
  });
});
