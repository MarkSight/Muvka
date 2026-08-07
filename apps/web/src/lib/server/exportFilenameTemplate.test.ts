import { describe, expect, it } from "vitest";
import { DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE, buildPromoExportFileName } from "./exportFilename";

const base = {
  gameName: "Crystal: Quest/??",
  sequence: 7,
  narrativeStyle: "cinematic/teaser",
  durationSec: 15,
  aspect: "16:9" as const,
  locale: "en" as const,
};

describe("promo export filename template", () => {
  it("uses the configured default template with a path-safe 16x9 aspect", () => {
    expect(DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE).toBe(
      "{gameName}_{sequence}_{narrativeStyle}_{durationSec}s_{aspect}.mp4",
    );
    expect(buildPromoExportFileName(base)).toBe("Crystal_Quest_007_cinematic_teaser_15s_16x9.mp4");
  });

  it("replaces illegal filename characters instead of allowing path segments", () => {
    expect(
      buildPromoExportFileName({
        ...base,
        gameName: "A<B>:C|D\\E/F?G*\u0000",
        narrativeStyle: " style ",
      }),
    ).toBe("A_B_C_D_E_F_G_007_style_15s_16x9.mp4");
  });

  it("writes the vertical aspect as 9x16", () => {
    expect(buildPromoExportFileName({ ...base, aspect: "9:16" })).toBe(
      "Crystal_Quest_007_cinematic_teaser_15s_9x16.mp4",
    );
  });

  it("renders a rewritten template and only includes requested fields", () => {
    expect(
      buildPromoExportFileName({
        ...base,
        template: "{sequence}-{aspect}-{locale}.mp4",
      }),
    ).toBe("007-16x9-en.mp4");
  });
});
