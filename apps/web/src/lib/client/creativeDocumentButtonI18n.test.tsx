import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../i18n/dictionaries";
import { isCreativeDocumentTaskActive, taskButtonState } from "./taskButtons";

describe("空缺创作文档按钮可见契约", () => {
  for (const locale of ["en", "zh", "ja"] as const) {
    it(`${locale} 首次生成、下一集生成和活动状态文案完整`, () => {
      const labels = DICTIONARIES[locale];
      const initial = renderToStaticMarkup(
        <button type="button">{labels.generateCurrentContent}</button>,
      );
      const next = renderToStaticMarkup(
        <button type="button">{labels.generateNextEpisode}</button>,
      );
      const active = isCreativeDocumentTaskActive(
        [
          {
            type: "creative_document_generation",
            state: "running",
            payload: { target: "shooting_plan", episodeId: "sep_1" },
          },
        ],
        "shooting_plan",
        "sep_1",
      );
      const state = taskButtonState({
        label: labels.generateCurrentContent,
        activeLabel: labels.generating,
        active,
      });
      const running = renderToStaticMarkup(
        <button type="button" disabled={state.disabled}>
          {state.label}
        </button>,
      );

      expect(initial).toContain(labels.generateCurrentContent);
      expect(next).toContain(labels.generateNextEpisode);
      expect(running).toContain(labels.generating);
      expect(running).toContain("disabled");
    });

    it(`${locale} 衍生资产分析按钮文案与活动状态匹配（20260702-衍生资产确定性任务入口）`, () => {
      const labels = DICTIONARIES[locale];
      const initial = renderToStaticMarkup(
        <button type="button">{labels.analyzeDerivedAssets}</button>,
      );
      const active = isCreativeDocumentTaskActive(
        [
          {
            type: "creative_document_generation",
            state: "pending",
            payload: { target: "derived_assets", episodeId: "sep_1" },
          },
        ],
        "derived_assets",
        "sep_1",
      );
      const otherEpisode = isCreativeDocumentTaskActive(
        [
          {
            type: "creative_document_generation",
            state: "pending",
            payload: { target: "derived_assets", episodeId: "sep_2" },
          },
        ],
        "derived_assets",
        "sep_1",
      );

      expect(initial).toContain(labels.analyzeDerivedAssets);
      expect(active).toBe(true);
      expect(otherEpisode).toBe(false);
    });
  }
});
