import { describe, expect, it } from "vitest";
import { validatePromoAssetUpload } from "./promoAssetUpload";

describe("promo asset upload validation", () => {
  it("accepts mp4 gameplay footage", () => {
    expect(
      validatePromoAssetUpload({ type: "gameplay_clip", mimeType: "video/mp4", bytes: 1024 }),
    ).toEqual({ ok: true });
  });

  it("accepts webm and mov gameplay footage", () => {
    expect(
      validatePromoAssetUpload({ type: "gameplay_clip", mimeType: "video/webm", bytes: 1024 }),
    ).toEqual({ ok: true });
    expect(
      validatePromoAssetUpload({ type: "gameplay_clip", mimeType: "video/quicktime", bytes: 1024 }),
    ).toEqual({ ok: true });
  });

  it("rejects an unlisted video format and files over the default limit", () => {
    expect(
      validatePromoAssetUpload({ type: "gameplay_clip", mimeType: "video/avi", bytes: 1024 }),
    ).toEqual({ ok: false, code: "unsupported_media_type" });
    expect(
      validatePromoAssetUpload({
        type: "gameplay_clip",
        mimeType: "video/mp4",
        bytes: 200 * 1024 * 1024 + 1,
      }),
    ).toEqual({ ok: false, code: "file_too_large" });
  });
});
