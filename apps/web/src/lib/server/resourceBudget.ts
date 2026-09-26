/**
 * 响应体与附件的字节预算守卫：超限一律抛 `ResourceBudgetError`（HTTP 413），
 * 不会把超限内容完整读进内存或留在磁盘上。
 *
 * 单位：所有 `maxBytes` 与返回/统计值都是字节（按 `byteLength` 计，不是字符数）。
 * 边界：只做上限校验与流式计数；具体上限由调用方按资源类型传入并写进错误 message。
 * 失败后果：读取超限时取消响应体；落盘超限或出错时删掉写了一半的文件。
 * 注意：`writeResponseToFile` 以 `wx` 独占创建目标文件，路径已存在会直接失败，避免覆盖既有媒体。
 */

/** 预算超限错误：`code` 固定 `resource_too_large`，`status` 固定 413。 */
export class ResourceBudgetError extends Error {
  readonly code = "resource_too_large";
  readonly status = 413;

  /** 记录资源名与上限（字节）；message 形如 `<resource>_exceeds_<maxBytes>_bytes`。 */
  constructor(
    readonly resource: string,
    readonly maxBytes: number,
  ) {
    super(`${resource}_exceeds_${maxBytes}_bytes`);
    this.name = "ResourceBudgetError";
  }
}

/**
 * 把响应体读成字节数组，边读边累计；一旦超过 `maxBytes` 就取消流并抛错。
 * 响应声明了 `content-length` 且超限时，在读取前直接拒绝。
 * 失败语义：读取过程中的流错误原样抛出，同时尽力取消 reader 释放连接。
 */
export async function readResponseBytes(
  response: Response,
  maxBytes: number,
  resource = "response",
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResourceBudgetError(resource, maxBytes);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ResourceBudgetError(resource, maxBytes);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * 把响应体流式写入 `path`，返回实际写入的字节数。
 * 预先声明超限时直接拒绝；写入过程中超限由 Transform 中断，`pipeline` 随后关闭文件。
 * 任何失败（含超限）都会 `rm` 掉目标文件，不留半成品；成功时文件权限为 0600。
 */
export async function writeResponseToFile(
  response: Response,
  path: string,
  maxBytes: number,
  resource = "response",
): Promise<number> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResourceBudgetError(resource, maxBytes);
  }
  let total = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        callback(new ResourceBudgetError(resource, maxBytes));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    const source = response.body
      ? Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    await pipeline(source, limiter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
    return total;
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 在预算内解码 base64 附件，返回 Buffer。
 * 先用编码长度估算拦一次（base64 每 4 个字符表示 3 字节，再减 padding），
 * 估算不超限也要在解码后按实际字节再判一次，防止估算被异常输入绕过。
 * 含非 base64 字符时抛 `invalid_base64`（属于格式错误，不是预算错误）。
 */
export function decodeBase64WithinBudget(
  encoded: string,
  maxBytes: number,
  resource = "attachment",
): Buffer {
  const normalized = encoded.replace(/\s/g, "");
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
  const estimated = Math.floor((normalized.length * 3) / 4) - padding;
  if (estimated > maxBytes) throw new ResourceBudgetError(resource, maxBytes);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) throw new Error("invalid_base64");
  const decoded = Buffer.from(normalized, "base64");
  if (decoded.byteLength > maxBytes) throw new ResourceBudgetError(resource, maxBytes);
  return decoded;
}
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
