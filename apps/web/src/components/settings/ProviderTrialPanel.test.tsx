import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderTrialButton, ProviderTrialDialog, ProviderTrialPanel } from "./ProviderTrialPanel";

afterEach(() => {
  cleanup();
});

describe("D-1213 ProviderTrialPanel", () => {
  it("未勾选确认时主按钮禁用", () => {
    const onConfirm = vi.fn();
    render(
      <ProviderTrialDialog
        open={true}
        onClose={() => {}}
        onConfirm={onConfirm}
        modelName="vidu-q1"
        kind="video"
        providerId="vidu"
      />,
    );

    const submitBtn = screen.getByRole("button", {
      name: /Run Paid Trial|运行付费试生成/i,
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // 勾选确认
    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(submitBtn.disabled).toBe(false);
  });

  it("未保存 / 未测试时入口禁用并显示原因", () => {
    // 1. 未保存连接 (dirty=true)
    const { rerender } = render(
      <ProviderTrialButton
        dirty={true}
        lastTestOk={true}
        enabled={true}
        hasActiveTrial={false}
        onClick={() => {}}
      />,
    );
    let btn = screen.getByRole("button") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toMatch(/Save connection first|先保存连接/i);

    // 2. 未测试通过 (lastTestOk=false)
    rerender(
      <ProviderTrialButton
        dirty={false}
        lastTestOk={false}
        enabled={true}
        hasActiveTrial={false}
        onClick={() => {}}
      />,
    );
    btn = screen.getByRole("button") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toMatch(/Complete connection test first|先完成连接测试/i);
  });

  it.each(["en", "zh", "ja"] as const)("%s 三语警示文案各断言一条", (locale) => {
    window.localStorage.setItem("mal_locale", locale);
    render(
      <I18nProvider>
        <ProviderTrialDialog
          open={true}
          onClose={() => {}}
          onConfirm={() => {}}
          modelName="vidu-q1"
          kind="video"
          providerId="vidu"
        />
      </I18nProvider>,
    );
    const dict = DICTIONARIES[locale];
    expect(screen.getByText(dict["settings.connectionTrial.chargeWarning"])).toBeTruthy();
  });
});
