import { api } from "@/lib/api";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
/** 精修入口与血缘角标用真实语言 Provider 与查询客户端，只替换 HTTP、媒体渲染与精修对话框边界。 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaCandidate } from "./MediaCandidateStrip";
import { MediaCandidateStrip } from "./MediaCandidateStrip";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("./MediaPreview", () => ({
  MediaPreview: ({ onClick }: { onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      preview
    </button>
  ),
  resolveMediaSrc: (_projectId: string, src: string | null) => src,
}));
vi.mock("./ImageRefineDialog", () => ({
  ImageRefineDialog: ({ candidateId }: { candidateId: string }) => (
    <div data-testid="refine-dialog" data-candidate={candidateId} />
  ),
}));

function imageCandidate(overrides: Partial<MediaCandidate> = {}): MediaCandidate {
  return {
    id: "c1",
    targetKind: "asset",
    targetId: "a1",
    mediaKind: "image",
    state: "succeeded",
    filePath: "storage/one.png",
    selected: false,
    ...overrides,
  };
}

function setup(candidates: MediaCandidate[], kind: "image" | "audio" | "video" = "image") {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const ui = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <MediaCandidateStrip
          projectId="p1"
          candidates={candidates}
          kind={kind}
          ratio="1:1"
          onSelect={() => {}}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...ui, client };
}

/** 两个候选：c_parent 是血缘来源，c_child 带指定 derivation。 */
function lineagePair(derivation: {
  kind: string;
  sources: Array<{ role: string; sourceCandidateId: string | null; sourceExists: boolean }>;
}) {
  return [
    imageCandidate({ id: "c_parent" }),
    imageCandidate({
      id: "c_child",
      derivation,
    }),
  ];
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
});
afterEach(cleanup);

describe("精修入口（D-716）", () => {
  it("成功图片候选显示精修按钮，点击打开精修对话框且不发真实请求", () => {
    const ui = setup([imageCandidate()]);
    const button = ui.getByRole("button", { name: "Refine" });
    expect(button.tagName).toBe("BUTTON");
    // 键盘可达：原生 button 元素天然进入 Tab 序，禁用态之外不带正 tabindex。
    expect(button.getAttribute("tabindex")).toBe(null);
    fireEvent.click(button);
    expect(ui.getByTestId("refine-dialog").getAttribute("data-candidate")).toBe("c1");
    expect(api).not.toHaveBeenCalled();
  });

  it("非成功状态与视频条不出现精修按钮", () => {
    const failed = setup([imageCandidate({ state: "failed", filePath: null })]);
    expect(failed.queryByRole("button", { name: "Refine" })).toBeNull();
    const running = setup([imageCandidate({ state: "running", filePath: null })]);
    expect(running.queryByRole("button", { name: "Refine" })).toBeNull();
    const video = setup([imageCandidate()], "video");
    expect(video.queryByRole("button", { name: "Refine" })).toBeNull();
  });

  it("运行中的精修任务渲染占位格并标注进行中文案", async () => {
    const ui = setup([imageCandidate()]);
    ui.client.setQueryData(tasksQueryKey("p1"), {
      tasks: [
        {
          id: "task_refine_1",
          type: "image_refinement",
          state: "running",
          relatedObject: { kind: "asset", id: "a1" },
          createdAt: 1,
        },
      ],
    });
    // 缓存写入经 React 通知异步刷入，用 findBy 等待重渲染。
    const cell = await ui.findByTestId("refine-pending-cell");
    expect(cell.textContent).toContain("Refining…");
  });
});

describe("血缘角标（D-716）", () => {
  it("衍生候选显示血缘角标，来源仍在时为可点按钮并高亮来源格", () => {
    const ui = setup(
      lineagePair({
        kind: "inpaint",
        sources: [{ role: "base", sourceCandidateId: "c_parent", sourceExists: true }],
      }),
    );
    const badge = ui.getByRole("button", { name: "Inpainted" });
    expect(ui.container.querySelector('[class*="ring-2"]')).toBeNull();
    fireEvent.click(badge);
    // focusParent：来源格滚动并高亮（jsdom 无滚动布局，只断言高亮环挂到来源格）。
    expect(ui.container.querySelector('[class*="ring-2"]')).not.toBeNull();
  });

  it("来源已删除时角标降级为不可点提示", () => {
    const ui = setup(
      lineagePair({
        kind: "grid_split",
        sources: [{ role: "base", sourceCandidateId: "c_gone", sourceExists: false }],
      }),
    );
    const badge = ui.getByText("Grid split");
    expect(badge.tagName).toBe("SPAN");
    expect(badge.getAttribute("title")).toBe("The source candidate was deleted.");
    expect(ui.queryByRole("button", { name: "Grid split" })).toBeNull();
  });

  it("非图片血缘方式不显示角标", () => {
    const ui = setup(
      lineagePair({
        kind: "audio_trim",
        sources: [{ role: "base", sourceCandidateId: "c_parent", sourceExists: true }],
      }),
    );
    expect(ui.queryByText("Trimmed")).toBeNull();
  });
});
