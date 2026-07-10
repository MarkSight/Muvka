import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { dataRoot, materializeForProvider } from "@markartland/db";

export const LOCAL_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

function isAbsolutePath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value) || value.startsWith("\\\\");
}

export function resolveTrustedLocalFile(
  value: string,
  options: { maxBytes?: number } = {},
): string {
  const candidate = isAbsolutePath(value) ? value : materializeForProvider(value);
  const root = realpathSync(resolve(dataRoot()));
  const full = realpathSync(resolve(candidate));
  const rel = relative(root, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolutePath(rel)) {
    throw new Error("local_ref_outside_data_root");
  }
  const stat = statSync(full);
  if (!stat.isFile()) throw new Error("local_ref_not_file");
  if (stat.size > (options.maxBytes ?? LOCAL_MEDIA_MAX_BYTES)) {
    throw new Error("local_ref_too_large");
  }
  return full;
}
