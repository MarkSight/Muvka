import { ConnectionEndpointFields } from "@/components/settings/ConnectionEndpointFields";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { DICTIONARIES } from "./dictionaries";
import { I18nProvider } from "./provider";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

// 回归来源：docs/fixlog/2026-10-01-media-connections.md。
describe("regression: 媒体接入三语配置提示（2026-10-01）", () => {
  it.each(["zh", "en", "ja"] as const)("%s 渲染路径、异步格式和Coding Plan提示", (locale) => {
    localStorage.setItem("mal_locale", locale);
    const t = DICTIONARIES[locale];
    render(
      <I18nProvider>
        <ConnectionEndpointFields
          transport="generic_async_job"
          endpoints={{
            submitPath: "/videos/generations",
            pollPath: "/videos/tasks/{id}",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          }}
          onChange={() => {}}
          baseUrl="https://ark.cn-beijing.volces.com/api/coding/v3"
          kind="video"
        />
      </I18nProvider>,
    );
    expect(screen.getByLabelText(t.connectionsSubmitPath)).toHaveValue("/videos/generations");
    expect(screen.getByLabelText(t.connectionsPollPath)).toHaveValue("/videos/tasks/{id}");
    expect(screen.getByText(t.connectionsEndpointHint)).toBeVisible();
    expect(screen.getByText(t.connectionsAsyncHint)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(t.connectionsCodingPlanMedia);
    expect(t.connectionsModelTestUnknown.length).toBeGreaterThan(0);
    if (locale !== "en")
      expect(t.connectionsModelTestUnknown).not.toBe(DICTIONARIES.en.connectionsModelTestUnknown);
  });
  it("新文案在所有语言拥有相同键", () => {
    for (const key of [
      "connectionsEndpointHint",
      "connectionsAsyncHint",
      "connectionsCodingPlanMedia",
      "connectionsModelTestUnknown",
    ] as const) {
      for (const locale of ["zh", "en", "ja"] as const)
        expect(DICTIONARIES[locale][key].length).toBeGreaterThan(0);
    }
  });
});
