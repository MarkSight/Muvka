export const PROMO_GAMEPLAY_VIDEO_MAX_BYTES = 200 * 1024 * 1024;

const PROMO_UPLOAD_MIME_TYPES = {
  gameplay_clip: ["video/mp4", "video/webm", "video/quicktime"],
  card_art: ["image/png", "image/jpeg", "image/webp"],
  ui_capture: ["image/png", "image/jpeg", "image/webp"],
} as const;

export type PromoUploadAssetType = keyof typeof PROMO_UPLOAD_MIME_TYPES;

export function validatePromoAssetUpload(input: {
  type: string;
  mimeType: string;
  bytes: number;
}): { ok: true } | { ok: false; code: "unsupported_media_type" | "file_too_large" } {
  const allowed = PROMO_UPLOAD_MIME_TYPES[input.type as PromoUploadAssetType];
  if (!allowed || !(allowed as readonly string[]).includes(input.mimeType)) {
    return { ok: false, code: "unsupported_media_type" };
  }
  if (input.type === "gameplay_clip" && input.bytes > PROMO_GAMEPLAY_VIDEO_MAX_BYTES) {
    return { ok: false, code: "file_too_large" };
  }
  return { ok: true };
}

export function promoUploadStorageCategory(type: PromoUploadAssetType): "images" | "videos" {
  return type === "gameplay_clip" ? "videos" : "images";
}
