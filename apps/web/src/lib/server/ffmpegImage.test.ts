/**
 * 本地图像像素工具（D-703）：解码 / 编码 / 裁切走真实 ffmpeg，本机没有 ffmpeg 时整组跳过。
 * 临时目录只放 R: 或 CALLIOPE_TEMP_ROOT。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cropImageRects,
  decodeImageRaw,
  detectFfmpeg,
  encodeRawImagePng,
  probeImageDimensions,
} from "./ffmpeg";

const root = process.env.CALLIOPE_TEMP_ROOT ?? "R:claudeMarkArtLandE02-ffmpeg-image";
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "ffmpeg-image-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ffmpegAvailable = (await detectFfmpeg()).available;
const maybe = ffmpegAvailable ? describe : describe.skip;

function gradient(width: number, height: number) {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      data[i] = (x * 7) & 255;
      data[i + 1] = (y * 13) & 255;
      data[i + 2] = (x * y) & 255;
    }
  return { width, height, channels: 3 as const, data };
}

maybe("ffmpeg 图像像素工具", () => {
  it("编码 → 探测 → 解码 → 再编码再解码，rgb24 字节一致", async () => {
    const raw = gradient(37, 23);
    const png = join(dir, "a.png");
    await encodeRawImagePng(raw, png);
    expect(await probeImageDimensions(png)).toEqual({ width: 37, height: 23 });
    const back = await decodeImageRaw(png, { pixFmt: "rgb24" });
    expect(back.width).toBe(37);
    expect(back.channels).toBe(3);
    expect(back.data.equals(raw.data)).toBe(true);
    const png2 = join(dir, "b.png");
    await encodeRawImagePng(back, png2);
    const again = await decodeImageRaw(png2, { pixFmt: "rgb24" });
    expect(again.data.equals(raw.data)).toBe(true);
  });

  it("按 pixFmt 返回通道数，并可缩放到指定尺寸", async () => {
    const png = join(dir, "c.png");
    await encodeRawImagePng(gradient(40, 20), png);
    expect((await decodeImageRaw(png, { pixFmt: "gray" })).channels).toBe(1);
    expect((await decodeImageRaw(png, { pixFmt: "rgba" })).channels).toBe(4);
    const scaled = await decodeImageRaw(png, { pixFmt: "rgb24", width: 10, height: 5 });
    expect([scaled.width, scaled.height, scaled.data.length]).toEqual([10, 5, 150]);
  });

  it("编码目标已存在时拒绝覆盖", async () => {
    const png = join(dir, "exists.png");
    await encodeRawImagePng(gradient(4, 4), png);
    await expect(encodeRawImagePng(gradient(4, 4), png)).rejects.toThrow();
  });

  it("裁切输出尺寸等于矩形，顺序与 rects 一致", async () => {
    const png = join(dir, "d.png");
    await encodeRawImagePng(gradient(60, 40), png);
    const outs = [join(dir, "crop0.png"), join(dir, "crop1.png")];
    await cropImageRects(
      png,
      [
        { x: 0, y: 0, width: 30, height: 20 },
        { x: 30, y: 20, width: 30, height: 20 },
      ],
      outs,
    );
    expect(await probeImageDimensions(outs[0] as string)).toEqual({ width: 30, height: 20 });
    const second = await decodeImageRaw(outs[1] as string, { pixFmt: "rgb24" });
    const whole = await decodeImageRaw(png, { pixFmt: "rgb24" });
    const firstPixel = (30 + 20 * 60) * 3;
    expect([...second.data.subarray(0, 3)]).toEqual([
      ...whole.data.subarray(firstPixel, firstPixel + 3),
    ]);
  });

  it("非图片输入报 image_probe_failed", async () => {
    const txt = join(dir, "not-image.png");
    writeFileSync(txt, "hello, not an image");
    await expect(probeImageDimensions(txt)).rejects.toMatchObject({ code: "image_probe_failed" });
    expect(existsSync(txt) && readFileSync(txt, "utf8")).toContain("hello");
  });
});
