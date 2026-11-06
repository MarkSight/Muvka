/**
 * 测试用 ZIP 构造器：可以故意写出各种畸形归档（声明说谎、重叠、前置数据、加密位、符号链接）。
 *
 * 不复用生产写入器 `zipArchive.ts`：它只会写合法的 store 归档，而读取器要防的恰恰是不合法的输入。
 * 只在测试里使用，不得被产品代码引用。
 */

import { deflateRawSync } from "node:zlib";
import { crc32 } from "../../zipArchive";

export interface FixtureEntry {
  name: string;
  data?: Uint8Array | string;
  method?: "store" | "deflate";
  /** 目录条目：忽略 data，名字自行带 `/`。 */
  isDirectory?: boolean;
  /** 覆盖头里声明的原始大小（模拟声明说谎）。 */
  declaredSize?: number;
  /** 覆盖 CRC。 */
  crc?: number;
  /** 直接写入的压缩字节，绕过压缩；与 `declaredSize` 配合构造嵌套 / 炸弹。 */
  rawData?: Uint8Array;
  /** 通用标志位（默认置 UTF-8 位 0x0800）。 */
  flags?: number;
  /** 压缩方式代码覆盖（如 9 = deflate64，99 = AES）。 */
  methodCode?: number;
  /** 制作方主机，3 = 类 Unix；默认 0（DOS）。 */
  hostOs?: number;
  /** 外部属性；类 Unix 下高 16 位为 st_mode。 */
  externalAttr?: number;
  /** 中央目录里的本地头偏移覆盖；与 `skipWrite` 配合把条目藏进别的条目数据区。 */
  localOffset?: number;
  /** 不写本地头与数据，只写中央目录记录。 */
  skipWrite?: boolean;
  /** 原始名字节覆盖（构造非法 UTF-8）。 */
  nameBytes?: Uint8Array;
}

export interface BuildZipOptions {
  /** 前置数据；偏移会相应后移，模拟自解压包。 */
  prefix?: Uint8Array;
  /** 以 ZIP64 EOCD + 定位器 + 中央目录扩展字段表达。 */
  zip64?: boolean;
  /** 条目数写成与实际不同的值。 */
  eocdCountOverride?: number;
}

const FLAG_UTF8 = 0x0800;

function toBytes(data: Uint8Array | string | undefined): Buffer {
  if (data === undefined) return Buffer.alloc(0);
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

/** 一个条目的本地头与数据区字节，测试用它拼嵌套条目。 */
export function encodeLocalRecord(entry: FixtureEntry): { local: Buffer; data: Buffer } {
  const plain = entry.isDirectory ? Buffer.alloc(0) : toBytes(entry.data);
  const method = entry.method ?? "store";
  const data = entry.rawData
    ? Buffer.from(entry.rawData)
    : method === "deflate"
      ? deflateRawSync(plain)
      : plain;
  const name = entry.nameBytes ? Buffer.from(entry.nameBytes) : Buffer.from(entry.name, "utf8");
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(entry.flags ?? FLAG_UTF8, 6);
  local.writeUInt16LE(entry.methodCode ?? (method === "deflate" ? 8 : 0), 8);
  local.writeUInt32LE(entry.crc ?? crc32(plain), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(entry.declaredSize ?? plain.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  return { local, data };
}

export function buildZip(entries: FixtureEntry[], options: BuildZipOptions = {}): Buffer {
  const prefix = Buffer.from(options.prefix ?? []);
  const parts: Buffer[] = [prefix];
  const central: Buffer[] = [];
  let offset = prefix.length;
  for (const entry of entries) {
    const { local, data } = encodeLocalRecord(entry);
    const plain = entry.isDirectory ? Buffer.alloc(0) : toBytes(entry.data);
    const declared = entry.declaredSize ?? plain.length;
    const crc = entry.crc ?? crc32(plain);
    const name = entry.nameBytes ? Buffer.from(entry.nameBytes) : Buffer.from(entry.name, "utf8");
    const start = entry.localOffset ?? offset;
    const method = entry.methodCode ?? (entry.method === "deflate" ? 8 : 0);
    const extra = options.zip64 ? Buffer.alloc(28) : Buffer.alloc(0);
    if (options.zip64) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(declared), 4);
      extra.writeBigUInt64LE(BigInt(data.length), 12);
      extra.writeBigUInt64LE(BigInt(start), 20);
    }
    const head = Buffer.alloc(46 + name.length + extra.length);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(((entry.hostOs ?? 0) << 8) | 45, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(entry.flags ?? FLAG_UTF8, 8);
    head.writeUInt16LE(method, 10);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(options.zip64 ? 0xffffffff : data.length, 20);
    head.writeUInt32LE(options.zip64 ? 0xffffffff : declared, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt16LE(extra.length, 30);
    head.writeUInt32LE(entry.externalAttr ?? 0, 38);
    head.writeUInt32LE(options.zip64 ? 0xffffffff : start, 42);
    name.copy(head, 46);
    extra.copy(head, 46 + name.length);
    central.push(head);
    if (!entry.skipWrite) {
      parts.push(local, data);
      offset += local.length + data.length;
    }
  }
  const cd = Buffer.concat(central);
  const cdOffset = offset;
  parts.push(cd);
  offset += cd.length;
  const count = options.eocdCountOverride ?? entries.length;
  if (options.zip64) {
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeUInt16LE(45, 12);
    z64.writeUInt16LE(45, 14);
    z64.writeBigUInt64LE(BigInt(count), 24);
    z64.writeBigUInt64LE(BigInt(count), 32);
    z64.writeBigUInt64LE(BigInt(cd.length), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(z64, locator);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : count, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : count, 10);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : cd.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : cdOffset, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}
