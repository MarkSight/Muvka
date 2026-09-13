import { describe, expect, it } from "vitest";
import { HTML_LANG_BY_LOCALE } from "./provider";

/* T-E07-F04-043：可见语言切换必须同步浏览器文档语言，避免读屏器误读。 */
describe("HTML_LANG_BY_LOCALE", () => {
  it("maps every supported UI locale to an explicit BCP 47 document language", () => {
    expect(HTML_LANG_BY_LOCALE).toEqual({ en: "en", zh: "zh-CN", ja: "ja" });
  });
});
