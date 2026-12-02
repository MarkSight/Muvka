/**
 * 快速创建页三语：界面语言为 en 时整页不得出现 CJK 字符，zh / ja 下显示各自词条。
 *
 * fixture：`useI18n` 由 `locale` 变量驱动，取 `DICTIONARIES[locale]`；mutation 与路由用假返回，
 * `renderToStaticMarkup` 出静态 HTML。
 * 守护的契约：本页所有可见文案（标题、场景名与说明、简介标签 / 占位 / 提示、提交按钮）走字典，
 * 不再是中文字面量；新增文案的三语 key 齐全由 `dictionaries.test.ts` 兜底。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  locale: "en" as "en" | "zh" | "ja",
  projectType: "comic_drama",
  planId: null as string | null,
}));

vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    isPending: false,
    data:
      queryKey[0] === "project"
        ? { project: { name: "Studio", projectType: state.projectType } }
        : state.planId
          ? { planId: state.planId }
          : null,
  }),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "prj_1" }),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ t: DICTIONARIES[state.locale] }),
}));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import CreatePage from "./page";

const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;

describe("CreatePage i18n", () => {
  beforeEach(() => {
    state.locale = "en";
    state.projectType = "comic_drama";
    state.planId = null;
  });

  it("uses the existing project's scenario and offers the brief form", () => {
    const html = renderToStaticMarkup(<CreatePage />);
    expect(html).toContain(DICTIONARIES.en.scenario_comic_drama);
    expect(html).not.toContain('type="radio"');
    expect(html).toContain('id="create-brief"');
  });

  it("opens the current plan when the project already has one", () => {
    state.planId = "plan_1";
    const html = renderToStaticMarkup(<CreatePage />);
    expect(html).toContain("/p/prj_1/production?planId=plan_1");
    expect(html).not.toContain('id="create-brief"');
  });

  it("opens the regular production workspace for a legacy scenario", () => {
    state.projectType = "game_video";
    const html = renderToStaticMarkup(<CreatePage />);
    expect(html).toContain('href="/p/prj_1/production"');
    expect(html).not.toContain('id="create-brief"');
  });

  it("renders no CJK text when the interface language is en", () => {
    state.locale = "en";
    const html = renderToStaticMarkup(<CreatePage />);
    expect(html).not.toMatch(CJK);
    expect(html).toContain(DICTIONARIES.en.createPageTitle);
  });

  it.each(["zh", "ja"] as const)("renders localized copy in %s", (locale) => {
    state.locale = locale;
    const html = renderToStaticMarkup(<CreatePage />);
    expect(html).toContain(DICTIONARIES[locale].createPageTitle);
    expect(html).toContain(DICTIONARIES[locale].createSubmit);
  });
});
