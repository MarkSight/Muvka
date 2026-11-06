/** 蒙版合成与逐像素自检：编辑区外必须逐字节等于源图（docs/designs/2026-11-05-图像精修.md D-703）。 */
import { describe, expect, it } from "vitest";
import type { RawImage } from "./ffmpeg";
import {
  binarizeMask,
  compositeMaskedRgb,
  overlayRgba,
  verifyUnmaskedPixels,
} from "./imageMaskComposite";

/** 确定性伪随机，避免用例随机失败。 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function randomImage(width: number, height: number, channels: 1 | 3 | 4, seed: number): RawImage {
  const rnd = lcg(seed);
  const data = Buffer.alloc(width * height * channels);
  for (let i = 0; i < data.length; i += 1) data[i] = Math.floor(rnd() * 256);
  return { width, height, channels, data };
}

function randomMask(width: number, height: number, seed: number): Uint8Array {
  const rnd = lcg(seed);
  const out = new Uint8Array(width * height);
  // 先按块生成，保证存在连片编辑区，羽化才有意义
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1)
      out[y * width + x] = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 || rnd() < 0.1 ? 1 : 0;
  return out;
}

describe("binarizeMask", () => {
  it("阈值 128：127 为保留，128 为编辑", () => {
    const gray: RawImage = {
      width: 4,
      height: 1,
      channels: 1,
      data: Buffer.from([0, 127, 128, 255]),
    };
    expect([...binarizeMask(gray)]).toEqual([0, 0, 1, 1]);
  });
  it("rgb 输入取红通道", () => {
    const rgb: RawImage = {
      width: 2,
      height: 1,
      channels: 3,
      data: Buffer.from([200, 0, 0, 10, 255, 255]),
    };
    expect([...binarizeMask(rgb)]).toEqual([1, 0]);
  });
});

describe("compositeMaskedRgb", () => {
  it.each([0, 4, 32])("羽化 %i：编辑区外逐像素等于源", (featherPx) => {
    const w = 96;
    const h = 64;
    const src = randomImage(w, h, 3, 1);
    const gen = randomImage(w, h, 3, 2);
    const editMask = randomMask(w, h, 3);
    const out = compositeMaskedRgb({ src, gen, editMask, featherPx });
    expect(out.width).toBe(w);
    expect(out.channels).toBe(3);
    expect(verifyUnmaskedPixels(src, out, editMask)).toBeNull();
    for (let i = 0; i < w * h; i += 1) {
      if (editMask[i] === 0) {
        expect(
          out.data.subarray(i * 3, i * 3 + 3).equals(src.data.subarray(i * 3, i * 3 + 3)),
        ).toBe(true);
      }
    }
  });

  it("羽化 0：编辑区内整像素取生成图", () => {
    const src = randomImage(8, 8, 3, 5);
    const gen = randomImage(8, 8, 3, 6);
    const editMask = new Uint8Array(64).fill(1);
    const out = compositeMaskedRgb({ src, gen, editMask, featherPx: 0 });
    expect(out.data.equals(gen.data)).toBe(true);
  });

  it("羽化 > 0：编辑区边缘内侧出现过渡，中心仍为生成图", () => {
    const w = 64;
    const src: RawImage = { width: w, height: 1, channels: 3, data: Buffer.alloc(w * 3, 0) };
    const gen: RawImage = { width: w, height: 1, channels: 3, data: Buffer.alloc(w * 3, 255) };
    const editMask = new Uint8Array(w);
    for (let x = 16; x < 48; x += 1) editMask[x] = 1;
    const out = compositeMaskedRgb({ src, gen, editMask, featherPx: 8 });
    expect(out.data[15 * 3]).toBe(0);
    const edge = out.data[16 * 3] ?? 0;
    expect(edge).toBeGreaterThan(0);
    expect(edge).toBeLessThan(255);
    expect(out.data[32 * 3]).toBe(255);
  });

  it("尺寸不一致直接抛错", () => {
    const src = randomImage(4, 4, 3, 1);
    const gen = randomImage(5, 4, 3, 2);
    expect(() =>
      compositeMaskedRgb({ src, gen, editMask: new Uint8Array(16), featherPx: 0 }),
    ).toThrow();
  });
});

describe("verifyUnmaskedPixels", () => {
  it("定位编辑区外被篡改的第一个像素", () => {
    const w = 10;
    const h = 10;
    const src = randomImage(w, h, 3, 7);
    const editMask = new Uint8Array(w * h);
    editMask[0] = 1;
    const out: RawImage = { ...src, data: Buffer.from(src.data) };
    const idx = 4 * w + 3;
    out.data[idx * 3 + 1] = (out.data[idx * 3 + 1] ?? 0) ^ 0x01;
    expect(verifyUnmaskedPixels(src, out, editMask)).toEqual({ x: 3, y: 4 });
  });
  it("编辑区内的差异不算篡改", () => {
    const src = randomImage(4, 4, 3, 8);
    const editMask = new Uint8Array(16).fill(1);
    const out = randomImage(4, 4, 3, 9);
    expect(verifyUnmaskedPixels(src, out, editMask)).toBeNull();
  });
});

describe("overlayRgba", () => {
  it("透明处不变，不透明处取标记色，半透明按比例混合", () => {
    const src: RawImage = {
      width: 3,
      height: 1,
      channels: 3,
      data: Buffer.from([10, 20, 30, 10, 20, 30, 0, 0, 0]),
    };
    const overlay: RawImage = {
      width: 3,
      height: 1,
      channels: 4,
      data: Buffer.from([255, 0, 0, 0, 0, 255, 0, 255, 255, 255, 255, 128]),
    };
    const out = overlayRgba(src, overlay);
    expect(out.channels).toBe(3);
    expect([...out.data.subarray(0, 3)]).toEqual([10, 20, 30]);
    expect([...out.data.subarray(3, 6)]).toEqual([0, 255, 0]);
    expect([...out.data.subarray(6, 9)]).toEqual([128, 128, 128]);
  });
  it("尺寸不一致抛错", () => {
    const src = randomImage(2, 2, 3, 1);
    const overlay = randomImage(3, 2, 4, 2);
    expect(() => overlayRgba(src, overlay)).toThrow();
  });
});
