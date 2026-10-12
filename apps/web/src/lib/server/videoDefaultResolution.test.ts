/**
 * 视频未显式选档时的默认档位（D-317 / U8）：按项目画质映射到 profile 档位，不再取列表首项（480P 预览档）。
 *
 * 规格：
 *   1. 项目 720p → 本地 H3 的 768P；1080p → 2K；480p → 480P。
 *   2. 档位别名按大小写不敏感匹配，云端 Seedance 的 720p / 1080p、Hailuo 的 512P / 768P / 1080P 同口径。
 *   3. profile 里找不到对应档位（例如只有 480P）时退回列表首项，不凭空造档位。
 */
import { describe, expect, it } from "vitest";
import { defaultVideoResolution } from "./videoDefaultResolution";

describe("defaultVideoResolution", () => {
  const h3 = ["480P", "768P", "2K"];

  it.each([
    ["720p", h3, "768P"],
    ["1080p", h3, "2K"],
    ["480p", h3, "480P"],
    ["720p", ["480p", "720p"], "720p"],
    ["1080p", ["512P", "768P", "1080P"], "1080P"],
    ["720p", ["512P", "768P", "1080P"], "768P"],
  ])("项目画质 %s + 档位 %j → %s", (quality, available, expected) => {
    expect(defaultVideoResolution(quality, available)).toBe(expected);
  });

  it("项目画质为空时按默认 720p 算", () => {
    expect(defaultVideoResolution(null, h3)).toBe("768P");
  });

  it("找不到对应档位时退回列表首项", () => {
    expect(defaultVideoResolution("1080p", ["480P"])).toBe("480P");
  });

  it("列表为空返回 null，由调用方兜底", () => {
    expect(defaultVideoResolution("720p", [])).toBeNull();
  });
});
