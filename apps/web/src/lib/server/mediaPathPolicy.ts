/**
 * 媒体读取路径的两个纯策略：哪些入库引用允许出网，以及 `Range` 头怎么解析。
 *
 * 传进来的都是 data-root 相对引用（`storage/...` 或 `projects/<id>/uploads/...`）。
 * 调用方先按 `allowedMediaRoots` 做 realpath 校验，再用这里的文本判定收窄到项目范围；
 * 本模块不读文件系统，也不决定 Data Root 的位置（那是 `packages/db/src/dataRoot.ts` 的职责）。
 */

/** 闭区间字节范围，单位 bytes，首尾都含；`end` 已按文件大小裁过。 */
export type ByteRange = { start: number; end: number };

/**
 * 这个引用是否允许在当前项目下预览：共享的生成媒体（`storage/` 前缀）或本项目自己的上传目录。
 *
 * 别的项目上传、Data Root 根下的非媒体文件（例如 `markartland.sqlite`）都返回 false。
 * 只做前缀比较，不解析路径；真实路径与符号链接校验由 `resolveLocalMedia` 负责。
 */
export function isProjectMediaRef(dataRef: string, projectId: string): boolean {
  return dataRef.startsWith("storage/") || dataRef.startsWith(`projects/${projectId}/uploads/`);
}

/**
 * 解析单个字节范围。`null` 表示请求没带 `Range` 头；`"invalid"` 表示调用方必须回 416，
 * 不能把整个文件当成功响应发下去。
 *
 * 只支持单段 `bytes=`：多段、空值、反向（`20-10`）、起点越界、`-0` 都算无效；
 * `size` 不是正整数时也无效。后缀式 `bytes=-N` 取最后 N 字节，N 超过文件大小时从头开始；
 * 返回的 `end` 一律裁到 `size - 1`，因此区间永远落在文件内。
 */
export function parseSingleByteRangeHeader(
  value: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";

  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  ) {
    return "invalid";
  }

  if (first === null) {
    if (last === null || last <= 0) return "invalid";
    return { start: Math.max(size - last, 0), end: size - 1 };
  }
  if (first >= size) return "invalid";
  const end = last === null ? size - 1 : Math.min(last, size - 1);
  return first <= end ? { start: first, end } : "invalid";
}
