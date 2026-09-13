/** Minimal media signature checking to prevent MIME-type spoofing. */

function hasBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, index) => bytes[offset + index] === value);
}

function hasAscii(bytes: Uint8Array, offset: number, expected: string): boolean {
  return expected.split("").every((char, index) => bytes[offset + index] === char.charCodeAt(0));
}

/**
 * Check whether the first few bytes of a file match its declared MIME type.
 * Container codecs remain provider/preview concerns.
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
      return (
        hasAscii(bytes, 0, "ID3") ||
        (bytes[0] === 0xff && bytes[1] !== undefined && (bytes[1] & 0xe0) === 0xe0)
      );
    case "audio/wav":
      return hasAscii(bytes, 0, "RIFF") && hasAscii(bytes, 8, "WAVE");
    case "audio/ogg":
      return hasAscii(bytes, 0, "OggS");
    default:
      return false;
  }
}
