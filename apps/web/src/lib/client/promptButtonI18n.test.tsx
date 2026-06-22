import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../i18n/dictionaries";
import { promptButtonLabel, taskButtonState } from "./taskButtons";

describe("单对象提示词按钮可见契约", () => {
  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale} 首次生成、重新生成和生成中均渲染正确文案`, () => {
      const labels = DICTIONARIES[locale];
      const initial = renderToStaticMarkup(
        <button type="button">{promptButtonLabel(labels, false)}</button>,
      );
      const regenerate = renderToStaticMarkup(
        <button type="button">{promptButtonLabel(labels, true)}</button>,
      );
      const running = taskButtonState({
        label: promptButtonLabel(labels, true),
        activeLabel: labels.generating,
        active: true,
      });
      const active = renderToStaticMarkup(
        <button type="button" disabled={running.disabled}>
          {running.label}
        </button>,
      );

      expect(initial).toContain(labels.generatePrompt);
      expect(regenerate).toContain(labels.regeneratePrompt);
      expect(active).toContain(labels.generating);
      expect(active).toContain("disabled");
    });
  }
});
