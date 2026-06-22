import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EpisodeSelect } from "./EpisodeSelect";

describe("EpisodeSelect", () => {
  it("regression: 制作和画布的分集选择不再显示 EP1 EP01（20260622-制作与画布分集名称重复.md）", () => {
    const html = renderToStaticMarkup(
      <EpisodeSelect
        episodes={[
          { id: "sep_1", episode: 1, name: "EP01" },
          { id: "sep_2", episode: 2, name: "" },
        ]}
        value="sep_1"
        onChange={vi.fn()}
        ariaLabel="选择分集"
      />,
    );

    expect(html).toContain('<option value="sep_1" selected="">EP01</option>');
    expect(html).toContain('<option value="sep_2">EP02</option>');
    expect(html).not.toContain("EP1 EP01");
  });
});
