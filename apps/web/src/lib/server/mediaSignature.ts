/**
 * 上传时的媒体签名校验：比对文件头字节与声明 MIME 是否一致，挡住改扩展名/MIME 的伪装。
 *
 * 数据流：上传路由读到的前若干字节 + `file.type` → 本模块 → 不匹配即拒绝入库。
 * 边界：只做容器级签名，解码器细节交给 provider 与预览链路；不做完整文件校验。
 * 不变量：调用方传进来的字节数不足时比较自然失败，返回 false——未知与不足都按不匹配处理，
 * 不认识的 MIME 类型同样返回 false。
 */

/** 从 `offset` 起逐字节比较期望值；字节不足时比较失败。 */
function hasBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, index) => bytes[offset + index] === value);
}

/** 同 `hasBytes`，期望值是 ASCII 字符串（魔数里的可读标记）。 */
function hasAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  return expected.split("").every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

/**
 * 判断文件头是否符合声明的 MIME 类型。
 *
 * 覆盖图片、视频与音频三类容器的魔数；未列出的 MIME 一律返回 false（宁可拒绝）。
 * `ftyp` 放在偏移 4 检查，兼容 mp4/mov/m4a 共用的 box 结构。
 * 容器内部的编码细节不属于这里，留给 provider 与预览链路。
 */
export function matchesDeclaredMediaType(bytes: Uint8Array, mime: string): boolean {
  switch (mime) {
    case "image/png":
      return hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return hasBytes(bytes, 0, [0xff, 0xd8, 0xff]);
    case "image/webp":
      return hasAscii(bytes, 0, "RIFF") && hasAscii(bytes, 8, "WEBP");
    case "image/gif":
      return hasAscii(bytes, 0, "GIF87a") || hasAscii(bytes, 0, "GIF89a");
    case "video/mp4":
    case "video/quicktime":
    case "audio/mp4":
      return hasAscii(bytes, 4, "ftyp");
    case "video/webm":
      return hasBytes(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3]);
    case "audio/mpeg":
      // ID3 标签或 MPEG 帧同步头（11 位全 1）；短字节数组读不到第二字节时按不匹配处理。
      return (
        hasAscii(bytes, 0, "ID3") ||
        (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0)
      );
    case "audio/wav":
      return hasAscii(bytes, 0, "RIFF") && hasAscii(bytes, 8, "WAVE");
    case "audio/ogg":
      return hasAscii(bytes, 0, "OggS");
    default:
      // 没有登记魔数的类型不接受：签名校验只能证明「像」，证不了就拒绝。
      return false;
  }
}
