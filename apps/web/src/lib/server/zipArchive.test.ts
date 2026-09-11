import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { crc32, createZipStream, planZipEntries, sanitizeZipEntryName } from "./zipArchive";

/*
 * The archive is only useful if a real extractor accepts it, so the end-to-end
 * case is adjudicated by the system `unzip` rather than by re-reading our own
 * byte layout back with our own code.
 */

const dir = mkdtempSync(join(tmpdir(), "mal-zip-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function unzipAvailable(): boolean {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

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
    // Built at runtime rather than written as \u0000 escapes: the formatter
    // inlines those into real control bytes, which turns this source file
    // into a binary blob as far as git is concerned.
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
    const payloads = {
      "EP01-01.mp4": Buffer.from("first clip bytes ".repeat(4096)),
      "EP01-02.mp4": Buffer.alloc(0x20000, 7),
      "EP01-03.mp4": Buffer.from("third clip"),
    };
    const entries = Object.entries(payloads).map(([name, bytes]) => {
      const path = join(dir, name);
      writeFileSync(path, bytes);
      return { name, path, size: bytes.length, mtimeMs: statSync(path).mtimeMs };
    });

    const zipPath = join(dir, "out.zip");
    writeFileSync(zipPath, await collect(createZipStream(planZipEntries(entries))));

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
      createZipStream([{ name: "EP01-镜头01.mp4", path, size: 7, mtimeMs: Date.now() }]),
    );
    expect(bytes.readUInt16LE(6) & 0x0800).toBe(0x0800); // local header flag
    expect(bytes.includes(Buffer.from("EP01-镜头01.mp4", "utf8"))).toBe(true);
  });

  it("writes an empty but valid archive when there is nothing to pack", async () => {
    const bytes = await collect(createZipStream([]));
    expect(bytes.length).toBe(22);
    expect(bytes.readUInt32LE(0)).toBe(0x06054b50);
    expect(bytes.readUInt16LE(10)).toBe(0);
  });
});
