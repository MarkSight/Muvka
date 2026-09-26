/**
 * 游戏宣发素材上传的准入判定：类型与体积白名单，以及落盘时的存储分类。
 *
 * 数据通道：`assets/upload` 路由读取表单 → 本模块校验与分类 → 路由调用 `storeBytes` 与 `createAsset`。
 * 边界：本模块不落库、不写文件，也不管图片上限；图片的 20 MiB 与 100 个文件上限由上传路由维护。
 * 不变量：
 *   1. 被 `promoLiteralBoundaries.test.ts` 按源码文本扫描：不得出现带中文的字符串相等比较。
 *   2. 只有这里列出的类型键可以上传；类型未知一律按不支持处理，不猜默认值。
 */

/** 游戏视频上传上限，单位 bytes（200 MiB）。图片不走这个上限。 */
export const PROMO_GAMEPLAY_VIDEO_MAX_BYTES = 200 * 1024 * 1024;

/** 上传类型到 MIME 白名单；`gameplay_clip` 只收视频，另外两类只收图片。 */
const PROMO_UPLOAD_MIME_TYPES = {
  gameplay_clip: ["video/mp4", "video/webm", "video/quicktime"],
  card_art: ["image/png", "image/jpeg", "image/webp"],
  ui_capture: ["image/png", "image/jpeg", "image/webp"],
} as const;

/** 允许上传的宣发素材类型，取值与 `PROMO_UPLOAD_MIME_TYPES` 的键一致。 */
export type PromoUploadAssetType = keyof typeof PROMO_UPLOAD_MIME_TYPES;

/**
 * 判定一次上传是否放行。
 *
 * 失败返回稳定的 code：`unsupported_media_type`（类型或 MIME 不在白名单）与 `file_too_large`
 * （只有视频会超过 {@link PROMO_GAMEPLAY_VIDEO_MAX_BYTES}）；上传路由把后者映射为 413，其余映射为 400。
 * `input.bytes` 是 `File.size`，单位 bytes。本函数不做 IO。
 */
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

/** 返回存储目录分类：只有视频进 `videos`，其余图片类进 `images`。 */
export function promoUploadStorageCategory(type: PromoUploadAssetType): "images" | "videos" {
  return type === "gameplay_clip" ? "videos" : "images";
}
