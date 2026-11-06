/**
 * 局部重绘的本地像素合成与自检，全部是作用在原始像素缓冲上的纯函数，不触盘、不调子进程。
 * 「编辑区外逐像素等于源图」靠构造保证（alpha=0 直接拷贝字节），再由 verifyUnmaskedPixels 对最终输出复核。
 *
 * @see docs/designs/2026-11-05-图像精修.md（D-703）
 */
import type { RawImage } from "./ffmpeg";

/** 蒙版阈值：灰度（或红通道）>= 128 视为编辑区。 */
const MASK_EDIT_THRESHOLD = 128;

function pixelCount(image: RawImage): number {
  return image.width * image.height;
}

function assertSameSize(a: RawImage, b: RawImage, what: string): void {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`${what}: 尺寸不一致 ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
}

/** 蒙版二值化：多通道输入只看第一个通道（红）。返回长度 width*height，1 为编辑区。 */
export function binarizeMask(mask: RawImage): Uint8Array {
  const total = pixelCount(mask);
  const out = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    out[i] = (mask.data[i * mask.channels] ?? 0) >= MASK_EDIT_THRESHOLD ? 1 : 0;
  }
  return out;
}

/**
 * 对 0/255 蒙版做可分离盒式模糊（窗口 2r+1，越界取最近边缘像素）。
 * 用前缀和，复杂度与半径无关。
 */
function boxBlur255(
  editMask: Uint8Array,
  width: number,
  height: number,
  radius: number,
): Uint8Array {
  const window = radius * 2 + 1;
  const horizontal = new Uint16Array(width * height);
  const prefix = new Uint32Array(Math.max(width, height) + window * 2 + 1);

  // 一维 clamp 盒式模糊：把越界部分用边缘值延展后再取前缀和
  const blurLine = (
    get: (i: number) => number,
    length: number,
    put: (i: number, v: number) => void,
  ) => {
    const padded = length + radius * 2;
    prefix[0] = 0;
    for (let i = 0; i < padded; i += 1) {
      const src = Math.min(length - 1, Math.max(0, i - radius));
      prefix[i + 1] = (prefix[i] ?? 0) + get(src);
    }
    for (let i = 0; i < length; i += 1) {
      put(i, Math.round(((prefix[i + window] ?? 0) - (prefix[i] ?? 0)) / window));
    }
  };

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    blurLine(
      (x) => (editMask[row + x] ? 255 : 0),
      width,
      (x, v) => {
        horizontal[row + x] = v;
      },
    );
  }
  const result = new Uint8Array(width * height);
  for (let x = 0; x < width; x += 1) {
    blurLine(
      (y) => horizontal[y * width + x] ?? 0,
      height,
      (y, v) => {
        result[y * width + x] = v;
      },
    );
  }
  return result;
}

/**
 * 编辑区合成。alpha：编辑区内按 featherPx 做内侧羽化（盒式模糊后与二值蒙版取 min），编辑区外恒为 0。
 * out = round((gen*alpha + src*(255-alpha)) / 255)；alpha=0 的像素直接拷贝 src 字节，不经算术。
 * 输入必须是同尺寸 rgb24，gen 需调用方先缩放到源图尺寸。
 */
export function compositeMaskedRgb(input: {
  src: RawImage;
  gen: RawImage;
  editMask: Uint8Array;
  featherPx: number;
}): RawImage {
  const { src, gen, editMask, featherPx } = input;
  assertSameSize(src, gen, "compositeMaskedRgb");
  if (src.channels !== 3 || gen.channels !== 3) throw new Error("compositeMaskedRgb: 只接受 rgb24");
  const total = pixelCount(src);
  if (editMask.length !== total) throw new Error("compositeMaskedRgb: 蒙版长度与图像不符");

  const feather = Math.max(0, Math.floor(featherPx));
  const blurred = feather > 0 ? boxBlur255(editMask, src.width, src.height, feather) : null;
  const out = Buffer.from(src.data);
  for (let i = 0; i < total; i += 1) {
    if (!editMask[i]) continue;
    const alpha = blurred ? Math.min(blurred[i] ?? 0, 255) : 255;
    if (alpha === 0) continue;
    const base = i * 3;
    for (let c = 0; c < 3; c += 1) {
      const g = gen.data[base + c] ?? 0;
      const s = src.data[base + c] ?? 0;
      out[base + c] = alpha === 255 ? g : Math.round((g * alpha + s * (255 - alpha)) / 255);
    }
  }
  return { width: src.width, height: src.height, channels: 3, data: out };
}

/** 自检：编辑区外每个像素的所有通道都等于源图；返回第一个不一致像素（行优先）的坐标，全部一致返回 null。 */
export function verifyUnmaskedPixels(
  src: RawImage,
  out: RawImage,
  editMask: Uint8Array,
): { x: number; y: number } | null {
  assertSameSize(src, out, "verifyUnmaskedPixels");
  if (src.channels !== out.channels) throw new Error("verifyUnmaskedPixels: 通道数不一致");
  const total = pixelCount(src);
  const stride = src.channels;
  for (let i = 0; i < total; i += 1) {
    if (editMask[i]) continue;
    const base = i * stride;
    for (let c = 0; c < stride; c += 1) {
      if (src.data[base + c] !== out.data[base + c]) {
        return { x: i % src.width, y: Math.floor(i / src.width) };
      }
    }
  }
  return null;
}

/** 把 rgba 标记层按自身 alpha 合成到 rgb24 原图上（标记重绘的标注图）；透明像素字节不变。 */
export function overlayRgba(src: RawImage, overlay: RawImage): RawImage {
  assertSameSize(src, overlay, "overlayRgba");
  if (src.channels !== 3 || overlay.channels !== 4)
    throw new Error("overlayRgba: 需要 rgb24 原图与 rgba 标记层");
  const total = pixelCount(src);
  const out = Buffer.from(src.data);
  for (let i = 0; i < total; i += 1) {
    const alpha = overlay.data[i * 4 + 3] ?? 0;
    if (alpha === 0) continue;
    for (let c = 0; c < 3; c += 1) {
      const o = overlay.data[i * 4 + c] ?? 0;
      const s = src.data[i * 3 + c] ?? 0;
      out[i * 3 + c] = alpha === 255 ? o : Math.round((o * alpha + s * (255 - alpha)) / 255);
    }
  }
  return { width: src.width, height: src.height, channels: 3, data: out };
}
