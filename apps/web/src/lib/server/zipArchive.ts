/**
 * 零依赖的 store-only（不压缩）ZIP 写入器：把多个成片作为一次下载交给浏览器。
 *
 * 数据流：归档选择计划（条目名 + 来源）→ `planZipEntries` 清洗去重 →
 * `createZipStream` 边读边写出 → 归档下载路由的响应体。条目来源二选一：宿主文件（流式读两遍）或内存字节
 * （清单、项目切片库这类已在内存里的小条目）。
 * 不压缩是因为载荷本身就是压缩过的媒体容器，deflate 只烧 CPU、收益接近零。
 * 每个条目读两次（一次算 CRC32，一次流式输出），换取与文件大小无关的恒定内存，
 * 因为单集成片可能几百 MB。
 * 路径语义：`ZipEntry.name` 是归档条目路径；`planZipEntries` 产出的名字扁平、无分隔符，需要目录层级的调用方
 * （项目包的 `media/`、`chunks/`）自己拼名字并保证唯一，不经 `planZipEntries`。宿主路径只在
 * `source.path` 里，两者不可互用。
 * 调用方契约：`size` 必须等于来源的真实字节数（写出的是它，不重新 stat），否则归档损坏。
 */

import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
/** ZIP64 扩展字段的 id，值为大小/偏移等 64 位字段的容器。 */
const ZIP64_EXTRA_ID = 0x0001;
/** 32 位无符号上限；校验值达到它说明该字段要改用 ZIP64 表达。 */
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
/** 只置通用标志位第 11 位：表明条目名是 UTF-8；压缩方式 store、不加密。 */
const FLAG_UTF8 = 0x0800;

/** 条目字节来源：宿主文件（流式读取）或内存字节。 */
export type ZipEntrySource =
  | {
      kind: "file";
      /** 宿主文件系统绝对路径，已由调用方的路径策略校验过。 */
      path: string;
    }
  | { kind: "bytes"; bytes: Uint8Array };

/** 归档条目：`name` 是归档内路径，来源在 `source`，两者不可混用。 */
export interface ZipEntry {
  /** 归档条目路径；经 `planZipEntries` 的条目已清洗且去重（扁平、不含分隔符）。 */
  name: string;
  /** 来源字节数；必须与真实大小一致，写进本地头与中央目录的就是它。 */
  size: number;
  /** 修改时间，单位 ms（epoch）；缺省用写入时刻，1980 年前会钳到下限。 */
  mtimeMs?: number;
  source: ZipEntrySource;
}

/** CRC-32 查表，进程内建一次；建表用的多项式是 IEEE 反转形式。 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

/** 标准 CRC-32（IEEE）；分块调用时把上一次结果当 `seed` 传回来即可接着算。 */
export function crc32(chunk: Uint8Array, seed = 0): number {
  let c = ~seed;
  for (let i = 0; i < chunk.length; i++) {
    c = (CRC_TABLE[(c ^ (chunk[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return ~c >>> 0;
}

/**
 * 归档条目名不得带目录穿越与 shell 敏感字符——解压方会信任归档里的路径。
 * 分隔符与 Windows 保留字符统一压成 `-`，控制字符换成 `-`，长度截到 180，
 * 清完为空则退回 `file`。条目名保持扁平。
 */
export function sanitizeZipEntryName(name: string): string {
  const cleaned = name
    .split("")
    .map((ch) => ((ch.codePointAt(0) ?? 32) < 0x20 ? "-" : ch))
    .join("")
    .replace(/[\\/:*?"<>|]/g, "-")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "file";
}

/**
 * 一趟完成清洗与去重（重名判定忽略大小写，因为解压方所在的文件系统可能不区分）。
 * 两条不同的内容若解析出同名，第二个条目在解压时会静默覆盖第一个，所以要加序号后缀：
 * `name.mp4` → `name-2.mp4`。
 */
export function planZipEntries<T extends { name: string }>(entries: T[]): T[] {
  const used = new Map<string, number>();
  return entries.map((entry) => {
    const base = sanitizeZipEntryName(entry.name);
    const key = base.toLowerCase();
    const seen = used.get(key) ?? 0;
    used.set(key, seen + 1);
    if (seen === 0) return { ...entry, name: base };
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    return { ...entry, name: `${stem}-${seen + 1}${ext}` };
  });
}

/**
 * 换算成 DOS 时间（ZIP 头用的老格式）：秒只有 2 秒精度，年份以 1980 为起点。
 * 时间缺失、非法或早于 1980 时返回 `{ time: 0, date: 33 }`（1980-01-01）。
 */
function dosDateTime(mtimeMs: number | undefined): { time: number; date: number } {
  const d = new Date(mtimeMs ?? Date.now());
  const year = d.getFullYear();
  if (!Number.isFinite(d.getTime()) || year < 1980) return { time: 0, date: 33 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** 按小端写入 64 位整数；用 `BigInt` 转换，因此调用方传入的值必须在 Number 可精确表示的范围内。 */
function writeUInt64LE(buf: Buffer, value: number, offset: number): void {
  buf.writeBigUInt64LE(BigInt(Math.trunc(value)), offset);
}

interface CentralRecord {
  name: Buffer;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
}

/**
 * 写本地文件头。`size > U32_MAX` 时改用 ZIP64：32 位字段填 `0xffffffff`，
 * 真实大小放进扩展字段（id `0x0001`），版本需求从 20 提到 45。
 * 压缩方式固定 0（store），因此压缩后大小与原始大小相同，两处都写 `size`。
 */
function localHeader(entry: {
  name: Buffer;
  crc: number;
  size: number;
  time: number;
  date: number;
}): Buffer {
  const zip64 = entry.size > U32_MAX;
  const extraLength = zip64 ? 20 : 0;
  const head = Buffer.alloc(30 + entry.name.length + extraLength);
  head.writeUInt32LE(LOCAL_SIG, 0);
  head.writeUInt16LE(zip64 ? 45 : 20, 4); // 版本需求：ZIP64 为 45，普通为 20
  head.writeUInt16LE(FLAG_UTF8, 6);
  head.writeUInt16LE(0, 8); // 压缩方式 0：store
  head.writeUInt16LE(entry.time, 10);
  head.writeUInt16LE(entry.date, 12);
  head.writeUInt32LE(entry.crc, 14);
  head.writeUInt32LE(zip64 ? U32_MAX : entry.size, 18);
  head.writeUInt32LE(zip64 ? U32_MAX : entry.size, 22);
  head.writeUInt16LE(entry.name.length, 26);
  head.writeUInt16LE(extraLength, 28);
  entry.name.copy(head, 30);
  if (zip64) {
    const at = 30 + entry.name.length;
    head.writeUInt16LE(ZIP64_EXTRA_ID, at);
    head.writeUInt16LE(16, at + 2);
    writeUInt64LE(head, entry.size, at + 4);
    writeUInt64LE(head, entry.size, at + 12);
  }
  return head;
}

/**
 * 写中央目录记录。大小与偏移各自独立判断是否要 ZIP64：只要有一项超限就带扩展字段，
 * 扩展字段里的顺序固定为「原始大小、压缩后大小、本地头偏移」，因此只写超限的那几项。
 * 生成方版本固定写 45（ZIP64 规范的版本号），不支持 ZIP64 的字段照常写 32 位值。
 */
function centralHeader(record: CentralRecord): Buffer {
  const bigSize = record.size > U32_MAX;
  const bigOffset = record.offset > U32_MAX;
  const extraPayload = (bigSize ? 16 : 0) + (bigOffset ? 8 : 0);
  const extraLength = extraPayload > 0 ? extraPayload + 4 : 0;
  const head = Buffer.alloc(46 + record.name.length + extraLength);
  head.writeUInt32LE(CENTRAL_SIG, 0);
  head.writeUInt16LE(45, 4); // 生成方版本
  head.writeUInt16LE(extraLength > 0 ? 45 : 20, 6); // 版本需求
  head.writeUInt16LE(FLAG_UTF8, 8);
  head.writeUInt16LE(0, 10); // 压缩方式 0：store
  head.writeUInt16LE(record.time, 12);
  head.writeUInt16LE(record.date, 14);
  head.writeUInt32LE(record.crc, 16);
  head.writeUInt32LE(bigSize ? U32_MAX : record.size, 20);
  head.writeUInt32LE(bigSize ? U32_MAX : record.size, 24);
  head.writeUInt16LE(record.name.length, 28);
  head.writeUInt16LE(extraLength, 30);
  head.writeUInt16LE(0, 32); // 注释长度
  head.writeUInt16LE(0, 34); // 分卷号
  head.writeUInt16LE(0, 36); // 内部属性
  head.writeUInt32LE(0, 38); // 外部属性
  head.writeUInt32LE(bigOffset ? U32_MAX : record.offset, 42);
  record.name.copy(head, 46);
  if (extraLength > 0) {
    let at = 46 + record.name.length;
    head.writeUInt16LE(ZIP64_EXTRA_ID, at);
    head.writeUInt16LE(extraPayload, at + 2);
    at += 4;
    if (bigSize) {
      writeUInt64LE(head, record.size, at);
      writeUInt64LE(head, record.size, at + 8);
      at += 16;
    }
    if (bigOffset) writeUInt64LE(head, record.offset, at);
  }
  return head;
}

/**
 * 写结尾记录：条目数、中央目录大小或偏移任一超限时，先写 ZIP64 EOCD 与定位器，
 * 再写兼容用的传统 EOCD（超限字段填 `0xffffffff`/`0xffff`）。
 * 老解压器读传统 EOCD，支持 ZIP64 的读前者，两条记录都要在。
 */
function endRecords(records: CentralRecord[], cdOffset: number, cdSize: number): Buffer[] {
  const out: Buffer[] = [];
  const needsZip64 = records.length > U16_MAX - 1 || cdOffset > U32_MAX || cdSize > U32_MAX;
  if (needsZip64) {
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
    writeUInt64LE(z64, 44, 4); // 本记录长度减去前 12 字节
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeUInt32LE(0, 16);
    z64.writeUInt32LE(0, 20);
    writeUInt64LE(z64, records.length, 24);
    writeUInt64LE(z64, records.length, 32);
    writeUInt64LE(z64, cdSize, 40);
    writeUInt64LE(z64, cdOffset, 48);
    out.push(z64);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(ZIP64_LOCATOR_SIG, 0);
    locator.writeUInt32LE(0, 4);
    writeUInt64LE(locator, cdOffset + cdSize, 8);
    locator.writeUInt32LE(1, 16);
    out.push(locator);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Math.min(records.length, U16_MAX), 8);
  eocd.writeUInt16LE(Math.min(records.length, U16_MAX), 10);
  eocd.writeUInt32LE(Math.min(cdSize, U32_MAX), 12);
  eocd.writeUInt32LE(Math.min(cdOffset, U32_MAX), 16);
  eocd.writeUInt16LE(0, 20);
  out.push(eocd);
  return out;
}

/** 流式读完整文件算 CRC32；与输出阶段各读一次，换来恒定内存占用。 */
async function readCrc(path: string): Promise<number> {
  let crc = 0;
  for await (const chunk of createReadStream(path)) {
    crc = crc32(chunk as Buffer, crc);
  }
  return crc;
}

/**
 * 依次产出：每个条目的本地头与文件字节 → 全部中央目录记录 → 结尾记录。
 * `offset` 按已写出的字节数累加，中央目录里的偏移必须与最终流中的位置一致，
 * 所以两条记录都用同一份 `records` 快照。
 */
async function* zipChunks(entries: ZipEntry[]): AsyncGenerator<Buffer> {
  const records: CentralRecord[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const { time, date } = dosDateTime(entry.mtimeMs);
    const { source } = entry;
    const crc = source.kind === "file" ? await readCrc(source.path) : crc32(source.bytes);
    const header = localHeader({ name, crc, size: entry.size, time, date });
    records.push({ name, crc, size: entry.size, offset, time, date });
    yield header;
    offset += header.length;
    if (source.kind === "file") {
      for await (const chunk of createReadStream(source.path)) {
        yield chunk as Buffer;
      }
    } else {
      yield Buffer.from(source.bytes.buffer, source.bytes.byteOffset, source.bytes.byteLength);
    }
    offset += entry.size;
  }
  const cdOffset = offset;
  let cdSize = 0;
  for (const record of records) {
    const head = centralHeader(record);
    cdSize += head.length;
    yield head;
  }
  for (const tail of endRecords(records, cdOffset, cdSize)) yield tail;
}

/** 把条目流成 store-only ZIP；全程不缓冲整个文件，也不等在内存里攒出归档。 */
export function createZipStream(entries: ZipEntry[]): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from(zipChunks(entries))) as ReadableStream<Uint8Array>;
}
