/**
 * 零依赖 ZIP 读取器：EPUB / DOCX 解析与项目包导入共用，输入一律按不可信处理。
 *
 * 数据流：`openZipArchive` 一次性完成结构校验（EOCD / ZIP64、中央目录、本地头、区间不重叠、
 * 路径、符号链接、重名、声明值上限）→ 之后 `readEntry` / `openEntryStream` / `extractTo`
 * 按实际解压字节再校验一遍（声明值不可信）。校验全部 fail-closed，只抛 `ZipReadError`。
 * 上限由调用方显式传入，本模块不提供默认值；累计字节计数跨三种读取方式共享。
 * 不还原外部属性、不设可执行位；写入器是 `zipArchive.ts`，两者只共享 `crc32`。
 */

import { type FileHandle, lstat, mkdir, open, realpath, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { Readable } from "node:stream";
import { createInflateRaw } from "node:zlib";
import { crc32 } from "./zipArchive";

export interface ZipReadLimits {
  /** 条目数，含目录条目。 */
  maxEntries: number;
  /** 全部条目实际解压字节之和，单位 bytes。 */
  maxTotalUncompressedBytes: number;
  /** 单条目实际解压字节，单位 bytes。 */
  maxEntryUncompressedBytes: number;
  /** 单条目实际解压字节 / 压缩字节；只对超过 1 MiB 的条目判定。 */
  maxCompressionRatio: number;
}

export interface ZipEntryInfo {
  /** 归档条目路径，已通过路径规则，`/` 分隔；目录条目以 `/` 结尾。 */
  name: string;
  isDirectory: boolean;
  method: "store" | "deflate";
  /** 头声明的压缩字节数。 */
  compressedSize: number;
  /** 头声明的原始字节数，不可信，只用于提前拒绝。 */
  declaredSize: number;
  crc32: number;
  mtimeMs: number;
}

export type ZipReadErrorCode =
  | "zip_invalid"
  | "zip_unsupported"
  | "zip_encrypted"
  | "zip_entry_unsafe_path"
  | "zip_entry_symlink"
  | "zip_entry_duplicate"
  | "zip_limit_exceeded"
  | "zip_crc_mismatch"
  | "zip_extract_target_exists"
  | "zip_aborted";

export class ZipReadError extends Error {
  readonly code: ZipReadErrorCode;
  readonly entry?: string;
  readonly limit?: keyof ZipReadLimits;

  constructor(
    code: ZipReadErrorCode,
    message: string,
    extra: { entry?: string; limit?: keyof ZipReadLimits } = {},
  ) {
    super(message);
    this.name = "ZipReadError";
    this.code = code;
    if (extra.entry !== undefined) this.entry = extra.entry;
    if (extra.limit !== undefined) this.limit = extra.limit;
  }
}

export interface ZipArchiveReader {
  entries(): readonly ZipEntryInfo[];
  /** 小条目读入内存；`maxBytes` 进一步收紧单条目上限。 */
  readEntry(name: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer>;
  /** 大条目流式读出；按实际字节计数，越限以 `ZipReadError` 销毁流。 */
  openEntryStream(name: string, options?: { signal?: AbortSignal }): Readable;
  /** 全有或全无地解出到 `destDir`（宿主路径，必须已存在）；失败时删除本次写出的全部内容。 */
  extractTo(
    destDir: string,
    options?: { filter?: (entry: ZipEntryInfo) => boolean; signal?: AbortSignal },
  ): Promise<{ files: number; bytes: number }>;
  close(): Promise<void>;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
/** EOCD 注释区最长 64 KiB。 */
const MAX_COMMENT = 0xffff;
/** 中央目录整体读入内存，给它一个与条目数上限相称的硬顶。 */
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_NAME_BYTES = 1024;
const MAX_DEPTH = 32;
/** 压缩比只对超过这个字节数的条目判定，避免小文件误伤。 */
const RATIO_FLOOR_BYTES = 1024 * 1024;
const READ_CHUNK = 64 * 1024;
const RESERVED_DEVICE_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

interface ByteSource {
  size: number;
  read(position: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

interface InternalEntry extends ZipEntryInfo {
  nameBytes: Buffer;
  localOffset: number;
  /** 压缩数据起点，打开时按本地头算好。 */
  dataStart: number;
}

function bytesSource(bytes: Uint8Array): ByteSource {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    size: buffer.length,
    read: async (position, length) => buffer.subarray(position, position + length),
    close: async () => {},
  };
}

async function fileSource(path: string): Promise<ByteSource> {
  const handle: FileHandle = await open(path, "r");
  const size = (await handle.stat()).size;
  return {
    size,
    async read(position, length) {
      const out = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(out, filled, length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return filled === length ? out : out.subarray(0, filled);
    },
    close: () => handle.close(),
  };
}

function invalid(message: string, entry?: string): ZipReadError {
  return new ZipReadError("zip_invalid", message, entry === undefined ? {} : { entry });
}

function toSafeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid(`${what} is out of range`);
  return Number(value);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ZipReadError("zip_aborted", "operation aborted");
}

/**
 * 路径规则：名字节必须是合法 UTF-8。冒号一律拒绝（不只盘符）：Windows 上
 * `a.txt:stream` 会写进备用数据流，绕开后面的相对路径校验。
 */
function parseEntryName(nameBytes: Buffer): {
  name: string;
  segments: string[];
  isDirectory: boolean;
} {
  const bad = (message: string) => new ZipReadError("zip_entry_unsafe_path", message);
  if (nameBytes.length === 0 || nameBytes.length > MAX_NAME_BYTES)
    throw bad("entry name length is out of range");
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
  } catch {
    throw bad("entry name is not valid UTF-8");
  }
  const isDirectory = name.endsWith("/");
  const body = isDirectory ? name.slice(0, -1) : name;
  if (body.startsWith("/")) throw bad("entry name is absolute");
  if (name.includes("\\")) throw bad("entry name contains a backslash");
  if (name.includes(":")) throw bad("entry name contains a drive or stream separator");
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw bad("entry name contains a control character");
  }
  const segments = body.split("/");
  if (segments.length > MAX_DEPTH) throw bad("entry path is too deep");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..")
      throw bad("entry path has an empty or relative segment");
    if (segment.endsWith(".") || segment.endsWith(" "))
      throw bad("entry segment ends with a dot or space");
    const stem = segment.split(".")[0] ?? "";
    if (RESERVED_DEVICE_NAMES.test(stem.trimEnd()))
      throw bad("entry segment is a reserved device name");
  }
  return { name, segments, isDirectory };
}

function dosTimeToMs(date: number, time: number): number {
  const year = 1980 + (date >> 9);
  const month = ((date >> 5) & 0xf) - 1;
  const day = date & 0x1f;
  const ms = new Date(
    year,
    month,
    day,
    time >> 11,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  ).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

interface Located {
  entryCount: number;
  cdOffset: number;
  cdSize: number;
}

/** 从尾部定位 EOCD，必要时跟随 ZIP64 定位器；中央目录必须正好终止在结尾记录之前。 */
async function locateCentralDirectory(source: ByteSource): Promise<Located> {
  if (source.size < 22) throw invalid("file is too small to be a zip archive");
  const tailLength = Math.min(source.size, MAX_COMMENT + 22);
  const tailStart = source.size - tailLength;
  const tail = await source.read(tailStart, tailLength);
  let eocdIndex = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      eocdIndex = i;
      break;
    }
  }
  if (eocdIndex < 0) throw invalid("end of central directory record not found");
  const eocdPos = tailStart + eocdIndex;
  const disk = tail.readUInt16LE(eocdIndex + 4);
  const cdDisk = tail.readUInt16LE(eocdIndex + 6);
  const entriesOnDisk = tail.readUInt16LE(eocdIndex + 8);
  const entryTotal = tail.readUInt16LE(eocdIndex + 10);
  if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== entryTotal) {
    throw new ZipReadError("zip_unsupported", "multi-volume archives are not supported");
  }
  let located: Located = {
    entryCount: entryTotal,
    cdSize: tail.readUInt32LE(eocdIndex + 12),
    cdOffset: tail.readUInt32LE(eocdIndex + 16),
  };
  let endPos = eocdPos;
  if (eocdPos >= 20) {
    const locator = await source.read(eocdPos - 20, 20);
    if (locator.length === 20 && locator.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) {
        throw new ZipReadError("zip_unsupported", "multi-volume archives are not supported");
      }
      const z64Pos = toSafeNumber(locator.readBigUInt64LE(8), "zip64 record offset");
      if (z64Pos + 56 > eocdPos - 20) throw invalid("zip64 end record offset is out of range");
      const z64 = await source.read(z64Pos, 56);
      if (z64.length < 56 || z64.readUInt32LE(0) !== ZIP64_EOCD_SIG)
        throw invalid("zip64 end record signature mismatch");
      const recordSize = toSafeNumber(z64.readBigUInt64LE(4), "zip64 record size");
      if (recordSize !== 44 || z64Pos + 12 + recordSize !== eocdPos - 20) {
        throw invalid("zip64 end record has unexpected extensible data");
      }
      if (z64.readUInt32LE(16) !== 0 || z64.readUInt32LE(20) !== 0) {
        throw new ZipReadError("zip_unsupported", "multi-volume archives are not supported");
      }
      const countOnDisk = toSafeNumber(z64.readBigUInt64LE(24), "entry count");
      const count = toSafeNumber(z64.readBigUInt64LE(32), "entry count");
      if (countOnDisk !== count)
        throw new ZipReadError("zip_unsupported", "multi-volume archives are not supported");
      located = {
        entryCount: count,
        cdSize: toSafeNumber(z64.readBigUInt64LE(40), "central directory size"),
        cdOffset: toSafeNumber(z64.readBigUInt64LE(48), "central directory offset"),
      };
      endPos = z64Pos;
    }
  }
  if (located.cdOffset + located.cdSize !== endPos) {
    throw invalid("central directory does not end where the end record begins");
  }
  return located;
}

function parseZip64Extra(
  extra: Buffer,
  need: { size: boolean; compressed: boolean; offset: boolean },
  values: { size: number; compressed: number; offset: number },
): void {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    const bodyStart = at + 4;
    if (bodyStart + length > extra.length) throw invalid("extra field is truncated");
    if (id === 0x0001) {
      let cursor = bodyStart;
      const take = (what: string): number => {
        if (cursor + 8 > bodyStart + length) throw invalid("zip64 extra field is too short");
        const value = toSafeNumber(extra.readBigUInt64LE(cursor), what);
        cursor += 8;
        return value;
      };
      if (need.size) values.size = take("entry size");
      if (need.compressed) values.compressed = take("compressed size");
      if (need.offset) values.offset = take("local header offset");
      return;
    }
    at = bodyStart + length;
  }
  if (need.size || need.compressed || need.offset) throw invalid("zip64 extra field is missing");
}

async function readCentralEntries(
  source: ByteSource,
  located: Located,
  limits: ZipReadLimits,
): Promise<InternalEntry[]> {
  if (located.entryCount > limits.maxEntries) {
    throw new ZipReadError("zip_limit_exceeded", "too many entries", { limit: "maxEntries" });
  }
  if (located.cdSize > MAX_CENTRAL_DIRECTORY_BYTES) throw invalid("central directory is too large");
  const cd = await source.read(located.cdOffset, located.cdSize);
  if (cd.length !== located.cdSize) throw invalid("central directory is truncated");
  const entries: InternalEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let pos = 0;
  for (let i = 0; i < located.entryCount; i++) {
    if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== CENTRAL_SIG)
      throw invalid("central directory record is malformed");
    const madeBy = cd.readUInt16LE(pos + 4);
    const flags = cd.readUInt16LE(pos + 8);
    const methodCode = cd.readUInt16LE(pos + 10);
    const dosTime = cd.readUInt16LE(pos + 12);
    const dosDate = cd.readUInt16LE(pos + 14);
    const crc = cd.readUInt32LE(pos + 16);
    const compressed32 = cd.readUInt32LE(pos + 20);
    const size32 = cd.readUInt32LE(pos + 24);
    const nameLength = cd.readUInt16LE(pos + 28);
    const extraLength = cd.readUInt16LE(pos + 30);
    const commentLength = cd.readUInt16LE(pos + 32);
    const diskStart = cd.readUInt16LE(pos + 34);
    const external = cd.readUInt32LE(pos + 38);
    const offset32 = cd.readUInt32LE(pos + 42);
    const recordEnd = pos + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > cd.length) throw invalid("central directory record overruns the directory");
    const nameBytes = Buffer.from(cd.subarray(pos + 46, pos + 46 + nameLength));
    const extra = cd.subarray(pos + 46 + nameLength, pos + 46 + nameLength + extraLength);
    pos = recordEnd;

    const sizes = { size: size32, compressed: compressed32, offset: offset32 };
    parseZip64Extra(
      extra,
      {
        size: size32 === U32_MAX,
        compressed: compressed32 === U32_MAX,
        offset: offset32 === U32_MAX,
      },
      sizes,
    );
    if (diskStart !== 0 && diskStart !== U16_MAX)
      throw new ZipReadError("zip_unsupported", "multi-volume archives are not supported");
    // 加密位优先于方式判断：AES 条目的方式码是 99，不能被当成「不支持的压缩」放过
    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0 || (flags & 0x2000) !== 0) {
      throw new ZipReadError("zip_encrypted", "encrypted entries are not supported");
    }
    if (methodCode !== 0 && methodCode !== 8) {
      throw new ZipReadError(
        "zip_unsupported",
        `compression method ${methodCode} is not supported`,
      );
    }
    const parsed = parseEntryName(nameBytes);
    const host = madeBy >> 8;
    if ((host === 3 || host === 19) && ((external >>> 16) & 0o170000) === 0o120000) {
      throw new ZipReadError("zip_entry_symlink", "symbolic link entries are not allowed", {
        entry: parsed.name,
      });
    }
    const duplicateKey = (parsed.isDirectory ? parsed.name.slice(0, -1) : parsed.name)
      .normalize("NFC")
      .toLowerCase();
    if (seen.has(duplicateKey)) {
      throw new ZipReadError("zip_entry_duplicate", "duplicate entry name", { entry: parsed.name });
    }
    seen.add(duplicateKey);

    const method = methodCode === 0 ? "store" : "deflate";
    if (methodCode === 0 && sizes.compressed !== sizes.size)
      throw invalid("stored entry sizes disagree", parsed.name);
    if (parsed.isDirectory && sizes.size !== 0)
      throw invalid("directory entry has content", parsed.name);
    if (sizes.size > limits.maxEntryUncompressedBytes) {
      throw new ZipReadError("zip_limit_exceeded", "entry is too large", {
        entry: parsed.name,
        limit: "maxEntryUncompressedBytes",
      });
    }
    total += sizes.size;
    if (total > limits.maxTotalUncompressedBytes) {
      throw new ZipReadError("zip_limit_exceeded", "archive is too large", {
        entry: parsed.name,
        limit: "maxTotalUncompressedBytes",
      });
    }
    entries.push({
      name: parsed.name,
      isDirectory: parsed.isDirectory,
      method,
      compressedSize: sizes.compressed,
      declaredSize: sizes.size,
      crc32: crc,
      mtimeMs: dosTimeToMs(dosDate, dosTime),
      nameBytes,
      localOffset: sizes.offset,
      dataStart: 0,
    });
  }
  if (pos !== cd.length) throw invalid("central directory has trailing bytes");
  return entries;
}

/** 校验本地头与中央目录一致，算出数据起点，并保证各条目 `[头, 数据)` 区间互不重叠且从 0 开始。 */
async function verifyLocalHeaders(
  source: ByteSource,
  entries: InternalEntry[],
  cdOffset: number,
): Promise<void> {
  for (const entry of entries) {
    if (entry.localOffset + 30 > cdOffset)
      throw invalid("local header offset is out of range", entry.name);
    const head = await source.read(entry.localOffset, 30 + entry.nameBytes.length);
    if (head.length < 30 + entry.nameBytes.length || head.readUInt32LE(0) !== LOCAL_SIG) {
      throw invalid("local header signature mismatch", entry.name);
    }
    const localFlags = head.readUInt16LE(6);
    if ((localFlags & 0x1) !== 0)
      throw new ZipReadError("zip_encrypted", "encrypted entries are not supported", {
        entry: entry.name,
      });
    const localMethod = head.readUInt16LE(8);
    if (localMethod !== (entry.method === "store" ? 0 : 8))
      throw invalid("local header method mismatch", entry.name);
    if (
      head.readUInt16LE(26) !== entry.nameBytes.length ||
      !head.subarray(30).equals(entry.nameBytes)
    ) {
      throw invalid("local header name mismatch", entry.name);
    }
    entry.dataStart = entry.localOffset + 30 + entry.nameBytes.length + head.readUInt16LE(28);
    if (entry.dataStart + entry.compressedSize > cdOffset)
      throw invalid("entry data overruns the central directory", entry.name);
  }
  const ordered = [...entries].sort((a, b) => a.localOffset - b.localOffset);
  const first = ordered[0];
  if (first && first.localOffset !== 0)
    throw invalid("data precedes the first local header", first.name);
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1] as InternalEntry;
    const next = ordered[i] as InternalEntry;
    if (next.localOffset < prev.dataStart + prev.compressedSize) {
      throw invalid("entry ranges overlap", next.name);
    }
  }
}

export async function openZipArchive(
  input: { kind: "file"; path: string } | { kind: "bytes"; bytes: Uint8Array },
  limits: ZipReadLimits,
  options: { signal?: AbortSignal } = {},
): Promise<ZipArchiveReader> {
  throwIfAborted(options.signal);
  const source = input.kind === "file" ? await fileSource(input.path) : bytesSource(input.bytes);
  let entries: InternalEntry[];
  try {
    const located = await locateCentralDirectory(source);
    entries = await readCentralEntries(source, located, limits);
    await verifyLocalHeaders(source, entries, located.cdOffset);
  } catch (error) {
    await source.close();
    throw error;
  }
  return createReader(source, entries, limits);
}

function createReader(
  source: ByteSource,
  entries: InternalEntry[],
  limits: ZipReadLimits,
): ZipArchiveReader {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const infos: ZipEntryInfo[] = entries.map(
    ({ name, isDirectory, method, compressedSize, declaredSize, crc32: crc, mtimeMs }) => ({
      name,
      isDirectory,
      method,
      compressedSize,
      declaredSize,
      crc32: crc,
      mtimeMs,
    }),
  );
  let totalBytes = 0;
  let closed = false;

  const lookup = (name: string): InternalEntry => {
    const entry = byName.get(name);
    if (!entry) throw invalid("entry not found", name);
    return entry;
  };

  async function* compressedChunks(
    entry: InternalEntry,
    signal?: AbortSignal,
  ): AsyncGenerator<Buffer> {
    let done = 0;
    while (done < entry.compressedSize) {
      throwIfAborted(signal);
      if (closed) throw new ZipReadError("zip_aborted", "archive reader is closed");
      const length = Math.min(READ_CHUNK, entry.compressedSize - done);
      const chunk = await source.read(entry.dataStart + done, length);
      if (chunk.length !== length) throw invalid("entry data is truncated", entry.name);
      done += length;
      yield chunk;
    }
  }

  /** 解压后的字节流；每个块都按实际字节检查声明、单条、累计与压缩比，结束时核对大小与 CRC。 */
  async function* entryChunks(
    entry: InternalEntry,
    opts: { maxBytes?: number; signal?: AbortSignal },
  ): AsyncGenerator<Buffer> {
    if (entry.isDirectory) return;
    if (opts.maxBytes !== undefined && entry.declaredSize > opts.maxBytes) {
      throw new ZipReadError("zip_limit_exceeded", "entry is larger than the requested maximum", {
        entry: entry.name,
        limit: "maxEntryUncompressedBytes",
      });
    }
    let produced = 0;
    let crc = 0;
    const account = (chunk: Buffer): void => {
      produced += chunk.length;
      totalBytes += chunk.length;
      crc = crc32(chunk, crc);
      if (produced > entry.declaredSize)
        throw invalid("entry is larger than its declared size", entry.name);
      if (
        produced > limits.maxEntryUncompressedBytes ||
        (opts.maxBytes !== undefined && produced > opts.maxBytes)
      ) {
        throw new ZipReadError("zip_limit_exceeded", "entry is too large", {
          entry: entry.name,
          limit: "maxEntryUncompressedBytes",
        });
      }
      if (totalBytes > limits.maxTotalUncompressedBytes) {
        throw new ZipReadError("zip_limit_exceeded", "archive is too large", {
          entry: entry.name,
          limit: "maxTotalUncompressedBytes",
        });
      }
      if (
        entry.method === "deflate" &&
        produced > RATIO_FLOOR_BYTES &&
        produced > entry.compressedSize * limits.maxCompressionRatio
      ) {
        throw new ZipReadError("zip_limit_exceeded", "compression ratio is too high", {
          entry: entry.name,
          limit: "maxCompressionRatio",
        });
      }
    };

    if (entry.method === "store") {
      for await (const chunk of compressedChunks(entry, opts.signal)) {
        account(chunk);
        yield chunk;
      }
    } else {
      const inflate = createInflateRaw();
      const feed = Readable.from(compressedChunks(entry, opts.signal), { objectMode: false });
      feed.on("error", (error) => inflate.destroy(error));
      feed.pipe(inflate);
      try {
        for await (const chunk of inflate) {
          throwIfAborted(opts.signal);
          account(chunk as Buffer);
          yield chunk as Buffer;
        }
      } catch (error) {
        if (error instanceof ZipReadError) throw error;
        throw invalid("deflate data is corrupt", entry.name);
      } finally {
        inflate.destroy();
        feed.destroy();
      }
    }
    if (produced !== entry.declaredSize)
      throw invalid("entry is smaller than its declared size", entry.name);
    if (crc !== entry.crc32) {
      throw new ZipReadError("zip_crc_mismatch", "entry CRC does not match", { entry: entry.name });
    }
  }

  async function writeEntry(
    entry: InternalEntry,
    target: string,
    signal?: AbortSignal,
  ): Promise<number> {
    const handle = await open(target, "wx", 0o644).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") {
        throw new ZipReadError("zip_extract_target_exists", "extract target already exists", {
          entry: entry.name,
        });
      }
      throw error;
    });
    let bytes = 0;
    try {
      for await (const chunk of entryChunks(entry, { signal })) {
        await handle.write(chunk);
        bytes += chunk.length;
      }
    } finally {
      await handle.close();
    }
    return bytes;
  }

  return {
    entries: () => infos,

    async readEntry(name, options = {}) {
      const entry = lookup(name);
      const chunks: Buffer[] = [];
      for await (const chunk of entryChunks(entry, options)) chunks.push(chunk);
      return Buffer.concat(chunks);
    },

    openEntryStream(name, options = {}) {
      const entry = lookup(name);
      return Readable.from(entryChunks(entry, options), { objectMode: false });
    },

    async extractTo(destDir, options = {}) {
      throwIfAborted(options.signal);
      const base = await realpath(destDir);
      const created: Array<{ path: string; directory: boolean }> = [];
      let files = 0;
      let bytes = 0;
      const ensureDirectories = async (segments: string[]): Promise<string> => {
        let current = base;
        for (const segment of segments) {
          current = join(current, segment);
          const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (stat === null) {
            await mkdir(current);
            created.push({ path: current, directory: true });
          } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new ZipReadError(
              "zip_entry_unsafe_path",
              "extract path crosses a link or a file",
              {
                entry: segment,
              },
            );
          }
        }
        return current;
      };
      try {
        for (const entry of entries) {
          if (options.filter && !options.filter(entry)) continue;
          throwIfAborted(options.signal);
          const segments = (entry.isDirectory ? entry.name.slice(0, -1) : entry.name).split("/");
          const rel = relative(base, join(base, ...segments));
          if (rel.startsWith("..") || isAbsolute(rel)) {
            throw new ZipReadError("zip_entry_unsafe_path", "entry escapes the destination", {
              entry: entry.name,
            });
          }
          if (entry.isDirectory) {
            await ensureDirectories(segments);
            continue;
          }
          const parent = await ensureDirectories(segments.slice(0, -1));
          const target = join(parent, segments[segments.length - 1] as string);
          created.push({ path: target, directory: false });
          try {
            bytes += await writeEntry(entry, target, options.signal);
          } catch (error) {
            // wx 失败说明文件不是本次创建的，登记要撤回，否则清理会删掉别人的文件
            if (error instanceof ZipReadError && error.code === "zip_extract_target_exists")
              created.pop();
            throw error;
          }
          files += 1;
        }
      } catch (error) {
        for (const item of created.reverse()) {
          await (item.directory ? rmdir(item.path) : unlink(item.path)).catch(() => {});
        }
        throw error;
      }
      return { files, bytes };
    },

    async close() {
      if (closed) return;
      closed = true;
      await source.close();
    },
  };
}
