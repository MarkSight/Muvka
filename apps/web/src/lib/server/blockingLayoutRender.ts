import { deflateSync } from "node:zlib";
import type { MarkArtLandDb } from "@markartland/db";
import type { PopulatedStoryboardBlocking } from "@markartland/shared";
import { type StorageCategory, storeBytes } from "./storage";

/**
 * D-012: renders a shot's blocking layout into a schematic top-down composition
 * reference bitmap (PNG). Deterministic and pure — no third-party graphics
 * library (Node's built-in `zlib` is core, not a dependency), no filesystem
 * access here. NOT consumed by any generation path yet — wiring is F04-002.
 */
export const BLOCKING_LAYOUT_MAX_DIMENSION_PX = 256;
const BACKGROUND_RGB: readonly [number, number, number] = [17, 17, 27];
const ACTOR_MARKER_RGB: readonly [number, number, number] = [16, 185, 129]; // emerald, matches editor UI
const CAMERA_MARKER_RGB: readonly [number, number, number] = [56, 189, 248]; // sky, matches editor UI
const MARKER_SIZE_PX = 8;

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

/** Same center-origin percent mapping used by BlockingEditor's stage view. */
function toPixel(value: number, span: number, dimensionPx: number): number {
  return Math.round(((value + span / 2) / span) * dimensionPx);
}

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

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type: truecolor (RGB)
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdr = pngChunk("IHDR", ihdrData);

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type: none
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
 * Pure, deterministic projection of a populated blocking layout into a PNG
 * reference bitmap: same input always produces byte-identical output.
 */
export function renderBlockingLayout(blocking: PopulatedStoryboardBlocking): Uint8Array {
  const { width, height } = canvasSize(blocking.stage);
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    pixels[i] = BACKGROUND_RGB[0];
    pixels[i + 1] = BACKGROUND_RGB[1];
    pixels[i + 2] = BACKGROUND_RGB[2];
  }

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

/** Render and persist the reference bitmap into the local object store. Returns its stored ref. */
export function renderAndStoreBlockingLayout(
  db: MarkArtLandDb,
  blocking: PopulatedStoryboardBlocking,
  category: StorageCategory = "images",
): string {
  return storeBytes(db, renderBlockingLayout(blocking), category, "image/png");
}
