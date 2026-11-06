/**
 * 送视觉模型的图片附件预算：把本机图片 / data URL / 远端 URL 规整成视觉请求里的 `image_url`。
 *
 * 数据流：连续性评估、拉片逐镜视觉说明 → 本模块 → 视觉模型请求。
 * 不变量：本机图片先 `statSync` 比较大小再读取，超限抛 `ResourceBudgetError`，绝不先整文件读入内存；
 * data URL 按估算长度判定，超限同样抛 `ResourceBudgetError`。
 * 边界：只管字节预算与 MIME，不选图、不缩图、不判断模型是否支持视觉。
 * 单位：字节（bytes）。
 * 设计来源：docs/designs/2026-11-05-拉片与语音识别.md（D-805）。
 */

import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { MAX_AGENT_ATTACHMENTS } from "@muvka/shared";
import { ResourceBudgetError, decodeBase64WithinBudget } from "./resourceBudget";

/** 单张送视觉模型的图片上限（512 KiB）；长边 640 px 的 JPEG 通常 40～150 KiB，留出余量。 */
export const VISION_IMAGE_MAX_BYTES = 512 * 1024;

/** 单次视觉调用最多附带的图片数：全局附件数上限与本用途需要（首 / 中 / 末三帧）的较小值。 */
export const VISION_IMAGES_PER_CALL_MAX = Math.min(MAX_AGENT_ATTACHMENTS, 3);

/** 按扩展名猜图片 MIME，未知一律按 `image/png`；查询串先去掉。 */
function imageMime(path: string): string {
  const extension = extname(path.split("?", 1)[0] ?? path).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  return "image/png";
}

/**
 * 转成视觉请求里的 URL：`http(s):` 原样返回；`data:` 按 base64 估算长度校验后原样返回；
 * 其余按本机路径先判大小再读成 data URL。
 */
export function readVisionImageDataUrl(path: string, maxBytes = VISION_IMAGE_MAX_BYTES): string {
  if (/^https?:/i.test(path)) return path;
  if (/^data:/i.test(path)) {
    const comma = path.indexOf(",");
    // 只校验长度，不改写内容；非 base64 的 data URL（没有 `;base64`）按字面长度判。
    if (comma >= 0 && /;base64$/i.test(path.slice(0, comma))) {
      decodeBase64WithinBudget(path.slice(comma + 1), maxBytes, "vision_image");
    } else if (path.length > maxBytes) {
      throw new ResourceBudgetError("vision_image", maxBytes);
    }
    return path;
  }
  if (statSync(path).size > maxBytes) throw new ResourceBudgetError("vision_image", maxBytes);
  return `data:${imageMime(path)};base64,${readFileSync(path).toString("base64")}`;
}
