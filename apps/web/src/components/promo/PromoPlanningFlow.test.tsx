import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en }) };
});

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ isLoading: true, isError: false, data: undefined }),
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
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
