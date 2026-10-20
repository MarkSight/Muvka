import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  locale: "en",
  tasks: [] as unknown[],
  mutation: null as any,
  invalidate: vi.fn(),
  api: vi.fn(async () => ({})),
}));
vi.mock("@/lib/api", () => ({ api: h.api }));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ t: DICTIONARIES[h.locale as keyof typeof DICTIONARIES] }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { tasks: h.tasks } }),
  useQueryClient: () => ({ invalidateQueries: h.invalidate }),
  useMutation: (options: unknown) => {
    h.mutation = options;
    return { mutate: () => h.mutation.mutationFn(), isPending: false, error: null };
  },
}));
import { CreativeDocumentGenerateButton } from "./CreativeDocumentGenerateButton";
afterEach(() => {
  h.tasks = [];
  vi.clearAllMocks();
});
describe("已有分镜自动修订入口", () => {
  it.each([
    ["en", "Auto Repair"],
    ["zh", "自动修订"],
    ["ja", "自動修正"],
  ])("%s 显示入口并提交修订模式", async (locale, label) => {
    h.locale = locale;
    const div = document.createElement("div");
    const root = createRoot(div);
    await act(async () => {
      root.render(
        <CreativeDocumentGenerateButton
          projectId="p"
          episodeId="ep"
          target="storyboard_table"
          mode="repair"
        />,
      );
    });
    expect(div.textContent).toContain(label);
    await act(async () => {
      div.querySelector("button")!.click();
    });
    expect(h.api).toHaveBeenCalledWith("/api/projects/p/creative-documents/generate", {
      method: "POST",
      json: { target: "storyboard_table", episodeId: "ep", mode: "repair" },
    });
    await act(async () => root.unmount());
  });
  it("活动修订任务禁用按钮并显示进度", async () => {
    h.locale = "en";
    h.tasks = [
      {
        id: "task",
        type: "creative_document_generation",
        state: "running",
        payload: { target: "storyboard_table", episodeId: "ep", mode: "repair" },
      },
    ];
    const div = document.createElement("div");
    const root = createRoot(div);
    await act(async () =>
      root.render(
        <CreativeDocumentGenerateButton
          projectId="p"
          episodeId="ep"
          target="storyboard_table"
          mode="repair"
        />,
      ),
    );
    expect(div.querySelector("button")!.disabled).toBe(true);
    expect(div.textContent).toContain("Repairing");
    await act(async () => root.unmount());
  });
});
