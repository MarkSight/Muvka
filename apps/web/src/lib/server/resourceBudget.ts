export class ResourceBudgetError extends Error {
  readonly code = "resource_too_large";
  readonly status = 413;

  constructor(
    readonly resource: string,
    readonly maxBytes: number,
  ) {
    super(`${resource}_exceeds_${maxBytes}_bytes`);
    this.name = "ResourceBudgetError";
  }
}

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
