/**
 * 把分镜的走位（blocking）画成一张俯视示意图 PNG，作为生成时的构图参考位图。
 *
 * 边界：只做投影与 PNG 编码，不碰文件系统——落盘交给 `storeBytes`；不引入第三方图形库
 * （`node:zlib` 是 Node 内置模块，不算依赖）。
 * 坐标：`x`/`y` 的单位是米，原点在舞台中心，与 `BlockingEditor` 的舞台视图同一口径；
 * 两边换算公式必须一起改，否则参考图与编辑器里看到的走位对不上。
 * 不变量：纯函数，同一输入必须产出逐字节相同的 PNG（测试按此断言），因此不得引入时间戳、
 * 随机数或依赖 Map/Set 遍历顺序的写法。
 * 历史：暂无任何生成链路消费本模块，接线见 F04-002。
 *
 * @see docs/designs/2026-08-26-空间预演与剪辑工程交接.md（D-008 走位 → 构图参考位图）
 */

import { deflateSync } from "node:zlib";
import type { MarkArtLandDb } from "@markartland/db";
import type { PopulatedStoryboardBlocking } from "@markartland/shared";
import { type StorageCategory, storeBytes } from "./storage";

/** 画布长边像素上限；短边按舞台宽深比等比缩放并按需取整。 */
export const BLOCKING_LAYOUT_MAX_DIMENSION_PX = 256;
/** 底色（RGB）：深色背景衬托浅色标记。 */
const BACKGROUND_RGB: readonly [number, number, number] = [17, 17, 27];
/** 演员标记色（RGB），与编辑器界面同一取值。 */
const ACTOR_MARKER_RGB: readonly [number, number, number] = [16, 185, 129];
/** 摄影机标记色（RGB），与编辑器界面同一取值。 */
const CAMERA_MARKER_RGB: readonly [number, number, number] = [56, 189, 248];
/** 标记方块边长，单位 px；演员与摄影机用同一尺寸。 */
const MARKER_SIZE_PX = 8;

/**
 * 按舞台宽深比算出画布尺寸：宽 ≥ 深时锁宽为 256，否则锁高为 256。
 * 短边四舍五入后至少 1 px，免得极端宽深比得到 0 宽或 0 高的位图。
 */
function canvasSize(stage: { widthM: number; depthM: number }): { width: number; height: number } {
  const aspect = stage.widthM / stage.depthM;
  return aspect >= 1
    ? {
        width: BLOCKING_LAYOUT_MAX_DIMENSION_PX,
        height: Math.max(1, Math.round(BLOCKING_LAYOUT_MAX_DIMENSION_PX / aspect)),
      }
    : {
        width: Math.max(1, Math.round(BLOCKING_LAYOUT_MAX_DIMENSION_PX * aspect)),
        height: BLOCKING_LAYOUT_MAX_DIMENSION_PX,
      };
}

/** 把以舞台中心为原点的米坐标映射成像素；与 `BlockingEditor` 的百分比映射同源。 */
function toPixel(value: number, span: number, dimensionPx: number): number {
  return Math.round(((value + span / 2) / span) * dimensionPx);
}

/**
 * 在像素缓冲上画一个实心方块标记；越出画布的部分直接裁掉，因此标记点可以贴着边缘。
 * `pixels` 是行优先的 RGB 三通道缓冲，长度必须是 `width * height * 3`。
 */
function paintSquare(
  pixels: Uint8Array,
  width: number,
  height: number,
  centerX: number,
  centerY: number,
  rgb: readonly [number, number, number],
): void {
  const half = Math.floor(MARKER_SIZE_PX / 2);
  for (let y = Math.max(0, centerY - half); y < Math.min(height, centerY + half); y++) {
    for (let x = Math.max(0, centerX - half); x < Math.min(width, centerX + half); x++) {
      const offset = (y * width + x) * 3;
      pixels[offset] = rgb[0];
      pixels[offset + 1] = rgb[1];
      pixels[offset + 2] = rgb[2];
    }
  }
}

/** PNG 分块校验用的 CRC-32（反转多项式 `0xedb88320`），返回无符号 32 位整数。 */
function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
}

/**
 * 拼一个 PNG 分块：4 字节大端数据长度 + 类型 + 数据 + 4 字节 CRC。
 * CRC 只覆盖类型和数据、不含长度字段，这是 PNG 规范的要求，改这里会产出打不开的图。
 */
function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/**
 * 手写最小 PNG 编码：签名 + IHDR + 单个 IDAT + IEND。
 * 每行数据前加 1 字节滤镜类型 0（无滤镜）；整幅图一次性 deflate，不做分块，因为画布最大
 * 256 px。写出的是 8 位真彩色无交错图像，不写 alpha 通道。
 */
function encodePng(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG 文件签名

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // 位深：每通道 8 位
  ihdrData[9] = 2; // 颜色类型 2：真彩色 RGB
  ihdrData[10] = 0; // 压缩方法 0：deflate
  ihdrData[11] = 0; // 滤镜方法 0：标准
  ihdrData[12] = 0; // 交错方式 0：不交错
  const ihdr = pngChunk("IHDR", ihdrData);

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // 该行滤镜类型：无
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(
      raw,
      y * (stride + 1) + 1,
    );
  }
  const idat = pngChunk("IDAT", deflateSync(raw));

  const iend = pngChunk("IEND", Buffer.alloc(0));

  return Buffer.concat([signature, ihdr, idat, iend]);
}

/**
 * 把一份已填充的走位数据投影成 PNG 参考位图：同一输入永远得到逐字节相同的输出。
 * 不读库、不落盘，需要持久化时用 {@link renderAndStoreBlockingLayout}。
 */
export function renderBlockingLayout(blocking: PopulatedStoryboardBlocking): Uint8Array {
  const { width, height } = canvasSize(blocking.stage);
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    pixels[i] = BACKGROUND_RGB[0];
    pixels[i + 1] = BACKGROUND_RGB[1];
    pixels[i + 2] = BACKGROUND_RGB[2];
  }

  // 先画演员、最后画摄影机：标记重叠时摄影机压在上层，便于辨认机位。
  for (const actor of blocking.actors) {
    paintSquare(
      pixels,
      width,
      height,
      toPixel(actor.x, blocking.stage.widthM, width),
      toPixel(actor.y, blocking.stage.depthM, height),
      ACTOR_MARKER_RGB,
    );
  }

  paintSquare(
    pixels,
    width,
    height,
    toPixel(blocking.camera.x, blocking.stage.widthM, width),
    toPixel(blocking.camera.y, blocking.stage.depthM, height),
    CAMERA_MARKER_RGB,
  );

  return encodePng(pixels, width, height);
}

/**
 * 渲染参考位图并写进本地对象存储，返回可被资产行引用的存储 ref。
 * 默认归类 `images`；`category` 决定落盘目录，调用方传别的值时需自行确认后续能取回。
 */
export function renderAndStoreBlockingLayout(
  db: MarkArtLandDb,
  blocking: PopulatedStoryboardBlocking,
  category: StorageCategory = "images",
): string {
  return storeBytes(db, renderBlockingLayout(blocking), category, "image/png");
}
