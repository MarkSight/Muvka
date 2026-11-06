import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import type { ModelParameterValues, VisibleModelParameterSpec } from "@muvka/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelParameterFields } from "./ModelParameterFields";

const MOCK_SPECS = [
  {
    type: "enum",
    key: "audioKind",
    labelKey: "generation.modelParams.audioKind" as any,
    options: [
      { value: "dialogue", labelKey: "generation.modelParams.audioKind.dialogue" as any },
      { value: "sfx", labelKey: "generation.modelParams.audioKind.sfx" as any },
    ],
    default: "dialogue",
  },
  {
    type: "boolean",
    key: "highQuality",
    labelKey: "generation.modelParams.audioKind" as any,
    default: false,
  },
  {
    type: "integer",
    key: "seed",
    labelKey: "generation.modelParams.audioKind" as any,
    min: 1,
    max: 100,
    step: 1,
    default: 42,
  },
  {
    type: "number",
    key: "guidance",
    labelKey: "generation.modelParams.audioKind" as any,
    min: 0,
    max: 10,
    step: 0.5,
    default: 7.5,
  },
] as unknown as VisibleModelParameterSpec[];

function Harness({
  specs = MOCK_SPECS,
  initialValues = {},
  density = "comfortable",
}: {
  specs?: VisibleModelParameterSpec[];
  initialValues?: ModelParameterValues;
  density?: "comfortable" | "compact";
}) {
  const [values, setValues] = useState<ModelParameterValues>(initialValues);
  return (
    <ModelParameterFields specs={specs} values={values} density={density} onChange={setValues} />
  );
}

afterEach(() => {
  cleanup();
});

describe("D-1209 ModelParameterFields", () => {
  it("四种类型渲染与夹取", () => {
    const { container } = render(<Harness />);
    // enum <= 4 项渲染为分段单选按钮
    expect(screen.getByRole("radio", { name: "Dialogue" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Sound effects" })).toBeTruthy();
    // boolean 渲染为 switch/checkbox
    expect(container.querySelector('input[type="checkbox"]')).toBeTruthy();
    // integer / number 渲染为滑杆与数字输入
    expect(container.querySelectorAll('input[type="range"]').length).toBe(2);
    expect(container.querySelectorAll('input[type="number"]').length).toBe(2);
  });

  it("恢复默认删除键而非写默认值", () => {
    let currentValues: ModelParameterValues = { audioKind: "sfx" };
    const onChange = vi.fn((next: ModelParameterValues) => {
      currentValues = next;
    });
    const { rerender } = render(
      <ModelParameterFields
        specs={MOCK_SPECS}
        values={currentValues}
        density="comfortable"
        onChange={onChange}
      />,
    );

    // 有覆盖值时显示「恢复默认」按钮
    const resetButtons = screen.getAllByRole("button", { name: /Reset to default|恢复默认/i });
    expect(resetButtons.length).toBeGreaterThan(0);
    fireEvent.click(resetButtons[0]!);

    // 删除键，而不是写默认值 "dialogue"
    expect(onChange).toHaveBeenCalledWith({});
    expect(currentValues).not.toHaveProperty("audioKind");
  });

  it.each(["en", "zh", "ja"] as const)("%s 三语标签与文案断言", (locale) => {
    window.localStorage.setItem("mal_locale", locale);
    render(
      <I18nProvider>
        <Harness />
      </I18nProvider>,
    );
    const dict = DICTIONARIES[locale];
    expect(screen.getAllByText(dict["generation.modelParams.audioKind"]).length).toBeGreaterThan(0);
  });
});
