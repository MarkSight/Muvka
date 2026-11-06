/**
 * 文本编码识别（D-602）：纯函数，只用运行时内置的 `TextDecoder`，不引入统计识别库。
 *
 * 判定顺序确定：BOM → 严格 UTF-8 → 无 BOM 的 UTF-16 启发 → 三种东亚编码按可读度评分。
 * 统计识别对短文本与 GB 系 / 日文混淆同样不可靠，最终仍要用户确认，所以低置信度只如实报告
 * 并附各候选的前 200 字符，由预览界面让用户选；不在这里猜。
 */
import type { DocumentTextEncoding } from "@muvka/shared";

export type EncodingConfidence = "high" | "low";

export interface EncodingDetection {
  encoding: DocumentTextEncoding;
  confidence: EncodingConfidence;
  /** 已规范化（换行统一、控制字符清除）的解码结果。 */
  text: string;
  /** 其他也能严格解码的候选；`sample` 是该编码解码结果的前 200 个字符。 */
  alternatives: Array<{ encoding: DocumentTextEncoding; sample: string }>;
}

export type DocumentEncodingErrorCode = "document_encoding_unknown" | "document_encoding_mismatch";

export class DocumentEncodingError extends Error {
  readonly code: DocumentEncodingErrorCode;

  constructor(code: DocumentEncodingErrorCode) {
    super(code);
    this.name = "DocumentEncodingError";
    this.code = code;
  }
}

/** 无 BOM 的 UTF-16 启发只看前 8 KiB。 */
const UTF16_PROBE_BYTES = 8 * 1024;
/** 偶数位或奇数位 NUL 占比达到它就按 UTF-16 试解码。 */
const UTF16_NUL_RATIO = 0.3;
/** 可读度只评前 20000 个字符：评分是启发，不需要读完整本书。 */
const SCORE_SAMPLE_CHARS = 20_000;
/** 最高可读度达到它且领先第二名足够多才算高置信。 */
const HIGH_READABILITY = 0.98;
const HIGH_MARGIN = 0.02;
const SAMPLE_CHARS = 200;

const EAST_ASIAN: readonly DocumentTextEncoding[] = ["gb18030", "big5", "shift_jis"];

function strictDecode(encoding: DocumentTextEncoding, bytes: Uint8Array): string | null {
  try {
    // ignoreBOM: true 让解码器保留 BOM；剥离由调用方按 BOM 判定显式完成。
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** 换行统一为 `\n`；删除 NUL 与除 `\t` `\n` 外的 C0 控制字符；不做全半角或 NFC 改写。 */
export function normalizeDocumentText(text: string): string {
  const unified = text.replace(/\r\n?/g, "\n");
  let result = "";
  for (const char of unified) {
    const code = char.charCodeAt(0);
    const control = code < 0x20 && code !== 0x09 && code !== 0x0a;
    if (!control) result += char;
  }
  return result;
}

function detectBom(bytes: Uint8Array): { encoding: DocumentTextEncoding; skip: number } | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: "utf-8", skip: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: "utf-16le", skip: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: "utf-16be", skip: 2 };
  }
  return null;
}

/** 无 BOM 的 UTF-16 倾向：返回 NUL 更多的那个字节序，两边都不到阈值返回 null。 */
function utf16Guess(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  const length = Math.min(bytes.length, UTF16_PROBE_BYTES);
  const half = Math.floor(length / 2);
  if (half === 0) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i + 1 < length; i += 2) {
    if (bytes[i] === 0) even += 1;
    if (bytes[i + 1] === 0) odd += 1;
  }
  const evenRatio = even / half;
  const oddRatio = odd / half;
  if (Math.max(evenRatio, oddRatio) < UTF16_NUL_RATIO) return null;
  // ASCII 为主的 UTF-16LE：低字节在偶数位，高字节（NUL）在奇数位。
  return oddRatio >= evenRatio ? "utf-16le" : "utf-16be";
}

/** 字节是否带 UTF-16 签名（BOM 或无 BOM 启发）；格式判定据此区分文本与二进制。 */
export function hasUtf16Signature(bytes: Uint8Array): boolean {
  const bom = detectBom(bytes);
  if (bom) return bom.encoding === "utf-16le" || bom.encoding === "utf-16be";
  const guess = utf16Guess(bytes);
  return guess !== null && strictDecode(guess, bytes) !== null;
}

function isReadable(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20 && code <= 0x7e) ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0xa0
  );
}

function readability(text: string): number {
  let total = 0;
  let readable = 0;
  for (const char of text) {
    total += 1;
    if (isReadable(char.codePointAt(0) ?? 0)) readable += 1;
    if (total >= SCORE_SAMPLE_CHARS) break;
  }
  return total === 0 ? 0 : readable / total;
}

function sampleOf(text: string): string {
  return [...normalizeDocumentText(text)].slice(0, SAMPLE_CHARS).join("");
}

function build(
  encoding: DocumentTextEncoding,
  confidence: EncodingConfidence,
  raw: string,
  alternatives: EncodingDetection["alternatives"] = [],
): EncodingDetection {
  return { encoding, confidence, text: normalizeDocumentText(raw), alternatives };
}

/**
 * 识别并解码文本字节。`override` 强制某编码：严格解码失败抛 `document_encoding_mismatch`，
 * 成功按 `high` 返回（用户已确认）。全部候选失败抛 `document_encoding_unknown`。
 */
export function detectTextEncoding(
  bytes: Uint8Array,
  options: { override?: DocumentTextEncoding } = {},
): EncodingDetection {
  const bom = detectBom(bytes);
  if (options.override) {
    const target = bom && bom.encoding === options.override ? bytes.subarray(bom.skip) : bytes;
    const text = strictDecode(options.override, target);
    if (text === null) throw new DocumentEncodingError("document_encoding_mismatch");
    return build(options.override, "high", text);
  }
  if (bom) {
    const text = strictDecode(bom.encoding, bytes.subarray(bom.skip));
    if (text === null) throw new DocumentEncodingError("document_encoding_unknown");
    return build(bom.encoding, "high", text);
  }
  const utf8 = strictDecode("utf-8", bytes);
  const guess = utf16Guess(bytes);
  // NUL 对 UTF-8 也是合法字节，所以 ASCII 为主的无 BOM UTF-16 会先通过严格 UTF-8；
  // 有 UTF-16 倾向时先试 UTF-16，试不通再退回 UTF-8（NUL 由规范化清除）。
  if (guess) {
    const text = strictDecode(guess, bytes);
    if (text !== null) return build(guess, "high", text);
  }
  if (utf8 !== null) return build("utf-8", "high", utf8);

  const candidates: Array<{ encoding: DocumentTextEncoding; text: string; score: number }> = [];
  for (const encoding of EAST_ASIAN) {
    const text = strictDecode(encoding, bytes);
    if (text !== null) candidates.push({ encoding, text, score: readability(text) });
  }
  // 同分时保持 EAST_ASIAN 的声明顺序（sort 稳定），相同输入结果确定。
  candidates.sort((a, b) => b.score - a.score);
  const [best, second] = candidates;
  if (!best) throw new DocumentEncodingError("document_encoding_unknown");
  const lead = best.score - (second?.score ?? 0);
  const confidence: EncodingConfidence =
    best.score >= HIGH_READABILITY && lead >= HIGH_MARGIN ? "high" : "low";
  const alternatives = candidates
    .slice(1)
    .map((candidate) => ({ encoding: candidate.encoding, sample: sampleOf(candidate.text) }));
  return build(best.encoding, confidence, best.text, alternatives);
}
