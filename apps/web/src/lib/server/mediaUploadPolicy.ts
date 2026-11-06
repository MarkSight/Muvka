/**
 * 上传准入的共享策略：MIME 白名单、单文件上限、文件名规则与落盘分类。
 *
 * 创作上传路由与画布粘贴路由共用这一份，不各写一张表。MIME 表与上限的声明处在
 * `packages/shared/src/mediaFormat.ts`（前端预检同样取那里的值），本模块只在服务端加上
 * 文件名校验与存储分类，不碰数据库与磁盘。
 */
import { UPLOAD_LIMITS, UPLOAD_MIME_KIND, type UploadMediaKind } from "@muvka/shared";
import type { StorageCategory } from "./storage";

export { UPLOAD_MIME_KIND };
export type { UploadMediaKind };

/** 单文件的种类上限，单位 bytes。单次写请求另有 `API_MUTATION_MAX_BYTES`，调用方按自己的通道再取较小值。 */
export function uploadLimitBytes(kind: UploadMediaKind): number {
  return UPLOAD_LIMITS[kind];
}

/**
 * 校验文件名：非空、≤255 字符、不含路径分隔符与控制字符。
 *
 * 只判形态，不改写名字；真正的落盘路径由 `storage` owner 生成，不采用用户给的名字。
 */
export function isValidUploadFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control-char check for filename safety
    !/[\u0000-\u001f\u007f]/.test(name)
  );
}

/** 媒体种类到 storage 分类目录的映射；落盘路径由 `storage` owner 决定。 */
export function uploadStorageCategory(kind: UploadMediaKind): StorageCategory {
  return kind === "image" ? "images" : kind === "video" ? "videos" : "audio";
}
