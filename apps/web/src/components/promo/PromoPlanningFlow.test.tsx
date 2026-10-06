// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en }) };
});

const rq = vi.hoisted(() => ({
  tasks: undefined as undefined | { tasks: Array<Record<string, unknown>> },
  invalidate: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  // 任务查询返回可控数据，其余查询保持加载中。
  useQuery: (options: { queryKey: readonly unknown[] }) =>
    options.queryKey[0] === "tasks"
      ? { isLoading: false, isError: false, data: rq.tasks }
      : { isLoading: true, isError: false, data: undefined },
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: rq.invalidate }),
}));

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { PromoPlanningFlow } from "./PromoPlanningFlow";

describe("PromoPlanningFlow card eyebrow", () => {
  it("renders localized eyebrows instead of the raw planning kind enum", () => {
    const html = renderToStaticMarkup(<PromoPlanningFlow projectId="project-1" />);
    for (const raw of ["clip_plan", "skeleton", "strategy"]) {
      expect(html).not.toContain(`>${raw}<`);
    }
    expect(html).toContain(DICTIONARIES.en.promoPlanningEyebrowClipPlan);
    expect(html).toContain(DICTIONARIES.en.promoPlanningEyebrowSkeleton);
    expect(html).toContain(DICTIONARIES.en.promoPlanningEyebrowStrategy);
  });
});
