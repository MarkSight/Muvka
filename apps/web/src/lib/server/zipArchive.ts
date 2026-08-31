import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

/*
 * D-009: a zero-dependency, store-only (uncompressed) ZIP writer used to hand
 * the browser several generated clips as one download.
 *
 * Store rather than deflate because every payload here is already a compressed
 * media container - deflating them burns CPU for ~0% gain. Each entry is read
 * twice: once to compute its CRC32, once to stream its bytes out. That keeps
 * memory flat regardless of file size, which matters because a single episode
 * can be hundreds of megabytes.
 */

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
/** store, no encryption; bit 11 marks the file name as UTF-8 */
const FLAG_UTF8 = 0x0800;

export interface ZipFileEntry {
  /** name inside the archive; sanitized and de-duplicated by `planZipEntries` */
  name: string;
  /** absolute path on disk, already validated by the caller's path policy */
  path: string;
  size: number;
  mtimeMs?: number;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

/** Standard CRC-32 (IEEE), chainable across chunks via `seed`. */
export function crc32(chunk: Uint8Array, seed = 0): number {
  let c = ~seed;
  for (let i = 0; i < chunk.length; i++) {
    c = (CRC_TABLE[(c ^ (chunk[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return ~c >>> 0;
}

/**
 * ZIP entry names must not carry directory traversal or shell-hostile
 * characters - an archive is extracted by tools that trust its paths.
 * Separators collapse to `-` so the archive stays flat.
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
 * Sanitize and de-duplicate in one pass. Two takes that resolve to the same
 * name would otherwise produce an archive whose second entry silently
 * overwrites the first on extraction.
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

function dosDateTime(mtimeMs: number | undefined): { time: number; date: number } {
  const d = new Date(mtimeMs ?? Date.now());
  const year = d.getFullYear();
  if (!Number.isFinite(d.getTime()) || year < 1980) return { time: 0, date: 33 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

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
  head.writeUInt16LE(zip64 ? 45 : 20, 4); // version needed
  head.writeUInt16LE(FLAG_UTF8, 6);
  head.writeUInt16LE(0, 8); // store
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

function centralHeader(record: CentralRecord): Buffer {
  const bigSize = record.size > U32_MAX;
  const bigOffset = record.offset > U32_MAX;
  const extraPayload = (bigSize ? 16 : 0) + (bigOffset ? 8 : 0);
  const extraLength = extraPayload > 0 ? extraPayload + 4 : 0;
  const head = Buffer.alloc(46 + record.name.length + extraLength);
  head.writeUInt32LE(CENTRAL_SIG, 0);
  head.writeUInt16LE(45, 4); // version made by
  head.writeUInt16LE(extraLength > 0 ? 45 : 20, 6); // version needed
  head.writeUInt16LE(FLAG_UTF8, 8);
  head.writeUInt16LE(0, 10); // store
  head.writeUInt16LE(record.time, 12);
  head.writeUInt16LE(record.date, 14);
  head.writeUInt32LE(record.crc, 16);
  head.writeUInt32LE(bigSize ? U32_MAX : record.size, 20);
  head.writeUInt32LE(bigSize ? U32_MAX : record.size, 24);
  head.writeUInt16LE(record.name.length, 28);
  head.writeUInt16LE(extraLength, 30);
  head.writeUInt16LE(0, 32); // comment length
  head.writeUInt16LE(0, 34); // disk number
  head.writeUInt16LE(0, 36); // internal attrs
  head.writeUInt32LE(0, 38); // external attrs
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

function endRecords(records: CentralRecord[], cdOffset: number, cdSize: number): Buffer[] {
  const out: Buffer[] = [];
  const needsZip64 = records.length > U16_MAX - 1 || cdOffset > U32_MAX || cdSize > U32_MAX;
  if (needsZip64) {
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(ZIP64_EOCD_SIG, 0);
    writeUInt64LE(z64, 44, 4); // size of this record minus its first 12 bytes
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

async function readCrc(path: string): Promise<number> {
  let crc = 0;
  for await (const chunk of createReadStream(path)) {
    crc = crc32(chunk as Buffer, crc);
  }
  return crc;
}

async function* zipChunks(entries: ZipFileEntry[]): AsyncGenerator<Buffer> {
  const records: CentralRecord[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const { time, date } = dosDateTime(entry.mtimeMs);
    const crc = await readCrc(entry.path);
    const header = localHeader({ name, crc, size: entry.size, time, date });
    records.push({ name, crc, size: entry.size, offset, time, date });
    yield header;
    offset += header.length;
    for await (const chunk of createReadStream(entry.path)) {
      yield chunk as Buffer;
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

/** Streams a store-only ZIP of `entries`; never buffers a whole file. */
export function createZipStream(entries: ZipFileEntry[]): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from(zipChunks(entries))) as ReadableStream<Uint8Array>;
}
