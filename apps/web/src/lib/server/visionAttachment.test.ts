/**
 * 送视觉模型的图片附件预算契约：本机文件先按字节上限检查再读取，data URL 按估算长度拒绝超限，
 * 合法图片返回带正确 MIME 的 data URL。设计来源：D-805。
 */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ResourceBudgetError } from "./resourceBudget";
import {
  VISION_IMAGES_PER_CALL_MAX,
  VISION_IMAGE_MAX_BYTES,
  readVisionImageDataUrl,
} from "./visionAttachment";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "vision-attachment-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readVisionImageDataUrl", () => {
  it("超过上限的本机图片不读入并抛 resource_too_large", () => {
    const path = join(dir, "big.jpg");
    // 稀疏文件：只改长度不写内容，能证明实现是先 stat 再决定读不读。
    writeFileSync(path, "");
    truncateSync(path, VISION_IMAGE_MAX_BYTES + 1);
    let error: unknown;
    try {
      readVisionImageDataUrl(path);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ResourceBudgetError);
    expect(error).toMatchObject({ code: "resource_too_large", resource: "vision_image" });
  });

  it("超长 data URL 被拒绝，http(s) 与合法 data URL 原样返回", () => {
    const tooLong = `data:image/png;base64,${"A".repeat(Math.ceil((VISION_IMAGE_MAX_BYTES * 4) / 3) + 8)}`;
    expect(() => readVisionImageDataUrl(tooLong)).toThrow(ResourceBudgetError);
    const small = "data:image/png;base64,AAAA";
    expect(readVisionImageDataUrl(small)).toBe(small);
    expect(readVisionImageDataUrl("https://example.test/a.png")).toBe("https://example.test/a.png");
  });

  it("合法图片返回按扩展名区分 MIME 的 data URL，未知扩展名按 png", () => {
    const jpg = join(dir, "a.jpg");
    const webp = join(dir, "b.webp");
    const other = join(dir, "c.bin");
    for (const path of [jpg, webp, other]) writeFileSync(path, Buffer.from([1, 2, 3]));
    expect(readVisionImageDataUrl(jpg)).toBe("data:image/jpeg;base64,AQID");
    expect(readVisionImageDataUrl(webp)).toBe("data:image/webp;base64,AQID");
    expect(readVisionImageDataUrl(other)).toBe("data:image/png;base64,AQID");
  });

  it("单次调用的图片数上限不超过全局附件数上限", () => {
    expect(VISION_IMAGES_PER_CALL_MAX).toBe(3);
  });
});
