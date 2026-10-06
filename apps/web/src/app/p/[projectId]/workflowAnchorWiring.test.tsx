/**
 * 工作流锚点接线的 tripwire：小说/剧本/制作三处都要报告当前对象。
 *
 * 为什么读源码而不是渲染：锚点是「页面把 objectKind + setAnchor 接上了没有」的结构
 * 事实，渲染三个页面要备齐各自的查询与 SSE。
 * 守护的契约：三个页面都调 `useWorkflowAnchor` 的 `setAnchor`，并各自上报正确的
 * `objectKind`（chapter / script_episode / storyboard）；制作页的模式选择与批量展开
 * 仍属偏好与 UI 边界，待办走 `workflow/todo`。
 */

import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { TrackModeSelector } from "@/components/workflow/TrackModeSelector";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";

// 轨道模式选择器的行为用例（T-E05-F01-023，F-061）与下面的源码 tripwire 共用本文件；
// mock 只影响 `@/lib/api` 与 i18n，源码读取用例不受影响。
const harness = vi.hoisted(() => ({
  modes: {} as Record<string, string>,
  failPut: false,
  /** 排队的 GET / PUT 回包闸门：测试手动放行以构造乱序。 */
  gates: [] as Array<() => void>,
  holdAnchorPut: false,
  puts: [] as unknown[],
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en, setLocale: vi.fn() }) };
});

vi.mock("@/lib/api", () => ({
  api: vi.fn(
    async (_path: string, options?: { method?: string; json?: Record<string, unknown> }) => {
      if (options?.method === "PUT") {
        harness.puts.push(options.json);
        const body = options.json ?? {};
        if (body.anchor !== undefined && harness.holdAnchorPut) {
          // 锚点写入的回包带的是写入时刻的旧模式表，并且延后到达。
          const snapshot = { ...harness.modes };
          await new Promise<void>((resolve) => harness.gates.push(resolve));
          return { anchor: null, trackModeByEpisode: snapshot };
        }
        if (harness.failPut) throw new Error("boom");
        Object.assign(harness.modes, (body.trackModeByEpisode as Record<string, string>) ?? {});
      }
      return { anchor: null, trackModeByEpisode: { ...harness.modes } };
    },
  ),
}));

function renderSelector(hasPending = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Harness() {
    const anchor = useWorkflowAnchor("p1");
    return (
      <>
        <button
          type="button"
          onClick={() =>
            anchor.setAnchor({
              stageId: "production",
              objectKind: "script_episode",
              objectId: "e1",
            })
          }
        >
          write-anchor
        </button>
        <TrackModeSelector projectId="p1" episodeId="e1" hasPendingStoryboardTodo={hasPending} />
      </>
    );
  }
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
}

describe("TrackModeSelector behavior (F-061)", () => {
  beforeEach(() => {
    harness.modes = {};
    harness.failPut = false;
    harness.holdAnchorPut = false;
    harness.gates = [];
    harness.puts = [];
  });
  afterEach(cleanup);

  it("switches the checked radio to fast after clicking it", async () => {
    renderSelector();
    const fast = await screen.findByRole("radio", { name: "Fast-track mode" });
    await waitFor(() => expect(fast).not.toBeDisabled());
    fireEvent.click(fast);
    await waitFor(() => expect(fast).toBeChecked());
    expect(harness.puts).toContainEqual({ trackModeByEpisode: { e1: "fast" } });
  });

  it("keeps fast checked when an older anchor write response lands afterwards", async () => {
    harness.holdAnchorPut = true;
    renderSelector();
    const fast = await screen.findByRole("radio", { name: "Fast-track mode" });
    fireEvent.click(screen.getByText("write-anchor"));
    await waitFor(() => expect(harness.gates.length).toBe(1), { timeout: 3000 });
    fireEvent.click(fast);
    await waitFor(() => expect(harness.modes.e1).toBe("fast"));
    // 旧锚点回包（不含 fast）此刻才到达，不得把单选打回 full。
    harness.gates[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fast).toBeChecked();
  });

  it("reverts and shows an error when the mode write fails", async () => {
    harness.failPut = true;
    renderSelector();
    const fast = await screen.findByRole("radio", { name: "Fast-track mode" });
    fireEvent.click(fast);
    expect(await screen.findByRole("alert")).toHaveTextContent(DICT_ERROR);
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "Full storyboard mode" })).toBeChecked(),
    );
  });
});

const DICT_ERROR = "Could not switch";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("workflow anchor wiring", () => {
  it("writes stable anchors from novel, script, and production objects", () => {
    const novel = read("./novel/page.tsx");
    const script = read("./script/page.tsx");
    const production = read("./production/page.tsx");
    for (const source of [novel, script, production]) {
      expect(source).toContain("useWorkflowAnchor");
      expect(source).toContain("setAnchor");
    }
    expect(novel).toContain('objectKind: "chapter"');
    expect(script).toContain('objectKind: "script_episode"');
    expect(production).toContain('objectKind: "storyboard"');
  });

  it("keeps the production mode and batched actions as preference/UI boundaries", () => {
    const production = read("./production/page.tsx");
    expect(production).toContain("<TrackModeSelector");
    expect(production).toContain("useBatchedExpand");
    expect(production).toContain("workflow/todo");
  });
});
