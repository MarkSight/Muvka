import { describe, expect, it } from "vitest";
import { normalizeScriptEpisodeInput } from "../scriptEpisodeInput.js";

describe("normalizeScriptEpisodeInput", () => {
  it("recovers title, episode number, and clean content from a tagged tool payload", () => {
    const normalized = normalizeScriptEpisodeInput({
      name: "",
      content: [
        '<scriptItem name="烤鸭穿越2050 EP3：第一只烤鸭">',
        "# 烤鸭穿越2050 EP3：第一只烤鸭",
        "正文第一行",
        "</scriptItem>",
      ].join("\n"),
    });

    expect(normalized).toEqual({
      name: "烤鸭穿越2050 EP3：第一只烤鸭",
      episode: 3,
      content: "# 烤鸭穿越2050 EP3：第一只烤鸭\n正文第一行",
      structured: undefined,
    });
  });

  it("keeps explicit metadata when the content is already clean", () => {
    const normalized = normalizeScriptEpisodeInput({
      name: "烤鸭穿越2050 EP1：穿越2050",
      episode: 1,
      content: "# 烤鸭穿越2050 EP1：穿越2050\n正文",
      structured: { beat: "opening" },
    });

    expect(normalized).toEqual({
      name: "烤鸭穿越2050 EP1：穿越2050",
      episode: 1,
      content: "# 烤鸭穿越2050 EP1：穿越2050\n正文",
      structured: { beat: "opening" },
    });
  });
});
