/**
 * ZIP 读取器契约测试（D-601 八条）。
 *
 * 畸形归档由 `__fixtures__/documents/zipFixture.ts` 手工构造；合法归档额外用生产写入器
 * `createZipStream` 产出一份，确认读写对称。符号链接条目用中央目录的外部属性表达，
 * 不依赖平台是否允许创建真实符号链接；`extractTo` 拒绝符号链接父目录的用例在平台不支持
 * 创建符号链接 / junction 时跳过该断言。
 * 临时目录只放 R: 或 CALLIOPE_TEMP_ROOT，不用系统临时目录。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type FixtureEntry,
  buildZip,
  encodeLocalRecord,
} from "./__fixtures__/documents/zipFixture";
import { crc32, createZipStream } from "./zipArchive";
import {
  type ZipReadError,
  type ZipReadErrorCode,
  type ZipReadLimits,
  openZipArchive,
} from "./zipArchiveReader";

const root = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E01-zip";
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "zip-reader-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LIMITS: ZipReadLimits = {
  maxEntries: 100,
  maxTotalUncompressedBytes: 10 * 1024 * 1024,
  maxEntryUncompressedBytes: 5 * 1024 * 1024,
  maxCompressionRatio: 200,
};

async function open(entries: FixtureEntry[], limits: Partial<ZipReadLimits> = {}, opts = {}) {
  return openZipArchive(
    { kind: "bytes", bytes: buildZip(entries, opts) },
    { ...LIMITS, ...limits },
  );
}

/** 断言 promise 以指定码拒绝，返回错误便于继续检查字段。 */
async function expectCode(
  run: () => Promise<unknown>,
  code: ZipReadErrorCode,
): Promise<ZipReadError> {
  try {
    await run();
  } catch (error) {
    expect((error as ZipReadError).code).toBe(code);
    return error as ZipReadError;
  }
  throw new Error(`expected ${code}, but it resolved`);
}

async function collect(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe("zipArchiveReader", () => {
  it("reads store and deflate entries written by the repo writer and by a deflate fixture with matching CRC", async () => {
    const hostFile = join(dir, "host.txt");
    writeFileSync(hostFile, "from the repo writer");
    const stream = createZipStream([
      { name: "a.txt", size: 20, source: { kind: "file", path: hostFile } },
    ]);
    const written = Buffer.from(await new Response(stream).arrayBuffer());
    const fromWriter = await openZipArchive({ kind: "bytes", bytes: written }, LIMITS);
    expect((await fromWriter.readEntry("a.txt")).toString()).toBe("from the repo writer");

    const text = "章节内容。".repeat(500);
    const zip = await open([
      { name: "plain.txt", data: "stored" },
      { name: "dir/deflated.txt", data: text, method: "deflate" },
      { name: "dir/", isDirectory: true },
    ]);
    expect(zip.entries().map((e) => [e.name, e.method, e.isDirectory])).toEqual([
      ["plain.txt", "store", false],
      ["dir/deflated.txt", "deflate", false],
      ["dir/", "store", true],
    ]);
    expect((await zip.readEntry("dir/deflated.txt")).toString("utf8")).toBe(text);
    expect((await collect(zip.openEntryStream("plain.txt"))).toString()).toBe("stored");
    await zip.close();
  });

  it("rejects entries whose actual inflated size exceeds the declared size", async () => {
    const zip = await open([
      { name: "liar.txt", data: "x".repeat(5000), method: "deflate", declaredSize: 10 },
    ]);
    await expectCode(() => zip.readEntry("liar.txt"), "zip_invalid");
  });

  it("rejects archives over maxEntries / per-entry bytes / total bytes / compression ratio with zip_limit_exceeded and the limit name", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.txt`, data: "a" }));
    expect(
      (await expectCode(() => open(many, { maxEntries: 4 }), "zip_limit_exceeded")).limit,
    ).toBe("maxEntries");
    const big = [{ name: "big.bin", data: "y".repeat(2000) }];
    expect(
      (await expectCode(() => open(big, { maxEntryUncompressedBytes: 1000 }), "zip_limit_exceeded"))
        .limit,
    ).toBe("maxEntryUncompressedBytes");
    const two = [
      { name: "a", data: "z".repeat(800) },
      { name: "b", data: "z".repeat(800) },
    ];
    expect(
      (await expectCode(() => open(two, { maxTotalUncompressedBytes: 1000 }), "zip_limit_exceeded"))
        .limit,
    ).toBe("maxTotalUncompressedBytes");
    // 压缩比：2 MiB 零字节压缩后极小，超过 1 MiB 后按比率判定
    const bomb = await open([
      { name: "bomb.bin", data: Buffer.alloc(2 * 1024 * 1024), method: "deflate" },
    ]);
    expect((await expectCode(() => bomb.readEntry("bomb.bin"), "zip_limit_exceeded")).limit).toBe(
      "maxCompressionRatio",
    );
  });

  it("shares the total budget across reads of one reader", async () => {
    // 声明总和（600）在预算内，同一条目读两次的实际累计（1200）才越限
    const zip = await open([{ name: "p", data: "q".repeat(600) }], {
      maxTotalUncompressedBytes: 1000,
    });
    await zip.readEntry("p");
    const err = await expectCode(() => zip.readEntry("p"), "zip_limit_exceeded");
    expect(err.limit).toBe("maxTotalUncompressedBytes");
  });

  it("rejects overlapping local-file ranges and prepended data as zip_invalid", async () => {
    const hidden: FixtureEntry = { name: "b.txt", data: "hidden" };
    const rec = encodeLocalRecord(hidden);
    const nested = Buffer.concat([rec.local, rec.data]);
    const outer: FixtureEntry = {
      name: "a.txt",
      rawData: nested,
      declaredSize: nested.length,
      crc: crc32(nested),
    };
    const aLocalLength = 30 + Buffer.byteLength("a.txt");
    await expectCode(
      () => open([outer, { ...hidden, skipWrite: true, localOffset: aLocalLength }]),
      "zip_invalid",
    );
    await expectCode(
      () =>
        open([{ name: "a.txt", data: "a" }], {}, { prefix: Buffer.from("MZ self extractor stub") }),
      "zip_invalid",
    );
  });

  it("rejects .., absolute, backslash, drive-letter, reserved-device and control-char names as zip_entry_unsafe_path", async () => {
    const bad = [
      "../evil.txt",
      "a/../../evil.txt",
      "/abs.txt",
      "a\\b.txt",
      "C:evil.txt",
      "dir/NUL.txt",
      "con",
      "a/COM1",
      "bell\u0007.txt",
      "a//b.txt",
      "trailing./x",
      "space /x",
    ];
    for (const name of bad) {
      await expectCode(() => open([{ name, data: "x" }]), "zip_entry_unsafe_path");
    }
    await expectCode(
      () => open([{ name: "x", nameBytes: Buffer.from([0xff, 0xfe, 0x41]), data: "x" }]),
      "zip_entry_unsafe_path",
    );
  });

  it("rejects symlink entries and case-insensitive duplicate names", async () => {
    await expectCode(
      () =>
        open([{ name: "link", data: "target", hostOs: 3, externalAttr: (0o120777 << 16) >>> 0 }]),
      "zip_entry_symlink",
    );
    await expectCode(
      () =>
        open([
          { name: "Readme.md", data: "1" },
          { name: "README.MD", data: "2" },
        ]),
      "zip_entry_duplicate",
    );
    await expectCode(
      () =>
        open([
          { name: "caf\u00e9.txt", data: "1" },
          { name: "cafe\u0301.txt", data: "2" },
        ]),
      "zip_entry_duplicate",
    );
  });

  it("extractTo writes nothing on failure and refuses to overwrite or follow a symlinked parent", async () => {
    const zip = await open([
      { name: "ok/one.txt", data: "1" },
      { name: "ok/two.txt", data: "2", crc: 1234 },
    ]);
    const dest = join(dir, "fail-dest");
    mkdirSync(dest);
    await expectCode(() => zip.extractTo(dest), "zip_crc_mismatch");
    expect(existsSync(join(dest, "ok"))).toBe(false);

    const good = await open([
      { name: "n/a.txt", data: "A" },
      { name: "n/b.txt", data: "B", method: "deflate" },
    ]);
    const okDest = join(dir, "ok-dest");
    mkdirSync(okDest);
    expect(await good.extractTo(okDest)).toEqual({ files: 2, bytes: 2 });
    expect(readFileSync(join(okDest, "n", "b.txt"), "utf8")).toBe("B");

    const again = await open([
      { name: "n/a.txt", data: "NEW" },
      { name: "n/z.txt", data: "Z" },
    ]);
    await expectCode(() => again.extractTo(okDest), "zip_extract_target_exists");
    expect(readFileSync(join(okDest, "n", "a.txt"), "utf8")).toBe("A");
    expect(existsSync(join(okDest, "n", "z.txt"))).toBe(false);

    const linkDest = join(dir, "link-dest");
    const outside = join(dir, "outside");
    mkdirSync(linkDest);
    mkdirSync(outside);
    let linked = true;
    try {
      symlinkSync(outside, join(linkDest, "n"), "junction");
    } catch {
      linked = false;
    }
    if (linked) {
      const escaping = await open([{ name: "n/escape.txt", data: "E" }]);
      await expectCode(() => escaping.extractTo(linkDest), "zip_entry_unsafe_path");
      expect(existsSync(join(outside, "escape.txt"))).toBe(false);
    }

    const aborted = new AbortController();
    aborted.abort();
    const abortDest = join(dir, "abort-dest");
    mkdirSync(abortDest);
    const pending = await open([{ name: "q/a.txt", data: "A" }]);
    await expectCode(() => pending.extractTo(abortDest, { signal: aborted.signal }), "zip_aborted");
    expect(existsSync(join(abortDest, "q"))).toBe(false);
  });

  it("rejects encrypted entries and unsupported methods; reads ZIP64 archives", async () => {
    await expectCode(() => open([{ name: "enc", data: "x", flags: 0x0801 }]), "zip_encrypted");
    await expectCode(
      () => open([{ name: "aes", data: "x", flags: 0x0801, methodCode: 99 }]),
      "zip_encrypted",
    );
    await expectCode(() => open([{ name: "d64", data: "x", methodCode: 9 }]), "zip_unsupported");
    const zip64 = await open(
      [
        { name: "a.txt", data: "zip64 a" },
        { name: "b.txt", data: "zip64 b", method: "deflate" },
      ],
      {},
      { zip64: true },
    );
    expect((await zip64.readEntry("b.txt")).toString()).toBe("zip64 b");
    expect(zip64.entries()).toHaveLength(2);
  });

  it("reads file sources by positioned reads", async () => {
    const path = join(dir, "source.zip");
    writeFileSync(path, buildZip([{ name: "f.txt", data: "from file" }]));
    const zip = await openZipArchive({ kind: "file", path }, LIMITS);
    expect((await zip.readEntry("f.txt")).toString()).toBe("from file");
    await zip.close();
  });
});
