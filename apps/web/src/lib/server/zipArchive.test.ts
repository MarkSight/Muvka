/**
 * 零依赖 ZIP 写入器的契约测试：写出的归档必须被真实解压器接受。
 *
 * 端到端用例交给系统 `unzip` 判定，而不是用本模块自己的代码回读自己写的字节——自读自校
 * 只能证明编解码自洽，不能证明第三方解压器能打开。机器上没有 `unzip` 时跳过该用例（断言直接
 * `return`），其余用例照跑。
 * 参考值 `0xcbf43926` 是 CRC-32 对 `123456789` 的公开校验值（IEEE 802.3 口径），
 * 用来确认实现用的不是别的 CRC 变体。
 * fixture 大小按覆盖目标取：重复 4096 次的文本用于跨读块的流式拼接，`0x20000`（128 KiB）
 * 大于默认读块，空缓冲用于零长度条目；时间字段取临时文件的真实 `mtimeMs`，
 * UTF-8 用例用 `Date.now()`，只验证标志位与条目名，不比对时间。
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { crc32, createZipStream, planZipEntries, sanitizeZipEntryName } from "./zipArchive";
import { openZipArchive } from "./zipArchiveReader";

const dir = mkdtempSync(join(tmpdir(), "mal-zip-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `unzip` 不存在时返回 false，让端到端用例降级为跳过而不是失败。 */
function unzipAvailable(): boolean {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** 收干整个流再返回字节；测试载荷都很小，不需要边收边处理。 */
async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

describe("crc32", () => {
  it("matches the published check value", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });

  it("chains across chunk boundaries", () => {
    const whole = Buffer.from("the quick brown fox jumps over the lazy dog");
    const chained = crc32(whole.subarray(10), crc32(whole.subarray(0, 10)));
    expect(chained).toBe(crc32(whole));
  });
});

describe("entry naming", () => {
  it("strips separators and control characters", () => {
    expect(sanitizeZipEntryName("../../etc/passwd")).toBe("..-..-etc-passwd");
    // 控制字符在运行时拼出来，不写成 `\u0000` 转义：格式化器会把转义还原成真实控制字节，
    // 那样这个源文件在 git 眼里就成了二进制。
    const withControlChars = `a${String.fromCharCode(0)}b${String.fromCharCode(31)}c.mp4`;
    expect(sanitizeZipEntryName(withControlChars)).toBe("a-b-c.mp4");
    expect(sanitizeZipEntryName("   ")).toBe("file");
  });

  it("de-duplicates so no entry silently overwrites another", () => {
    expect(
      planZipEntries([{ name: "EP01-01.mp4" }, { name: "EP01-01.mp4" }, { name: "x" }]),
    ).toEqual([{ name: "EP01-01.mp4" }, { name: "EP01-01-2.mp4" }, { name: "x" }]);
  });
});

describe("zip stream", () => {
  it("produces an archive the system unzip accepts, byte-identical on extraction", async () => {
    if (!unzipAvailable()) return;
    // 三个条目分别覆盖：跨读块的文本流、大于默认读块的二进制载荷、极小载荷。
    const payloads = {
      "EP01-01.mp4": Buffer.from("first clip bytes ".repeat(4096)),
      "EP01-02.mp4": Buffer.alloc(0x20000, 7),
      "EP01-03.mp4": Buffer.from("third clip"),
    };
    const entries = Object.entries(payloads).map(([name, bytes]) => {
      const path = join(dir, name);
      writeFileSync(path, bytes);
      return {
        name,
        size: bytes.length,
        mtimeMs: statSync(path).mtimeMs,
        source: { kind: "file" as const, path },
      };
    });

    const zipPath = join(dir, "out.zip");
    writeFileSync(zipPath, await collect(createZipStream(planZipEntries(entries))));

    // golden 取自 unzip -t 的固定成功输出；不同实现的措辞可能不同，这里只当存活探针用。
    const listed = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
    expect(listed).toContain("No errors detected");

    const outDir = join(dir, "extracted");
    execFileSync("unzip", ["-o", "-q", zipPath, "-d", outDir]);
    for (const [name, bytes] of Object.entries(payloads)) {
      expect(readFileSync(join(outDir, name)).equals(bytes)).toBe(true);
    }
  });

  it("marks names as UTF-8 so non-ASCII entries survive extraction", async () => {
    const path = join(dir, "unicode-source.mp4");
    writeFileSync(path, Buffer.from("unicode"));
    const bytes = await collect(
      createZipStream([
        {
          name: "EP01-镜头01.mp4",
          size: 7,
          mtimeMs: Date.now(),
          source: { kind: "file", path },
        },
      ]),
    );
    expect(bytes.readUInt16LE(6) & 0x0800).toBe(0x0800); // 本地头标志位第 11 位 = 名字为 UTF-8
    expect(bytes.includes(Buffer.from("EP01-镜头01.mp4", "utf8"))).toBe(true);
  });

  it("writes in-memory byte entries alongside file entries", async () => {
    const path = join(dir, "mixed-source.bin");
    const fileBytes = Buffer.from("file entry payload ".repeat(500));
    writeFileSync(path, fileBytes);
    const memoryBytes = new TextEncoder().encode('{"hello":"manifest"}');
    const bytes = await collect(
      createZipStream([
        {
          name: "manifest.json",
          size: memoryBytes.length,
          source: { kind: "bytes", bytes: memoryBytes },
        },
        { name: "media/1-clip.bin", size: fileBytes.length, source: { kind: "file", path } },
      ]),
    );
    const reader = await openZipArchive(
      { kind: "bytes", bytes },
      {
        maxEntries: 10,
        maxTotalUncompressedBytes: 1 << 20,
        maxEntryUncompressedBytes: 1 << 20,
        maxCompressionRatio: 50,
      },
    );
    try {
      // 条目顺序即写入顺序：内存条目排第一，清单必须是包里的第一条。
      expect(reader.entries().map((entry) => entry.name)).toEqual([
        "manifest.json",
        "media/1-clip.bin",
      ]);
      expect((await reader.readEntry("manifest.json")).equals(Buffer.from(memoryBytes))).toBe(true);
      expect((await reader.readEntry("media/1-clip.bin")).equals(fileBytes)).toBe(true);
    } finally {
      await reader.close();
    }
  });

  it("writes an empty but valid archive when there is nothing to pack", async () => {
    const bytes = await collect(createZipStream([]));
    // 空归档只有 22 字节的 EOCD 记录，签名 0x06054b50、条目数 0。
    expect(bytes.length).toBe(22);
    expect(bytes.readUInt32LE(0)).toBe(0x06054b50);
    expect(bytes.readUInt16LE(10)).toBe(0);
  });
});
