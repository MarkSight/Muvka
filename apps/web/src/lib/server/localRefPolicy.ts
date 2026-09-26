/**
 * 本地引用的信任边界：把 data ref 或宿主路径收敛成一个 provider / ffmpeg 可以读的绝对路径。
 *
 * 校验顺序是先 `realpath`（跟住符号链接）再比较 Data Root，所以「Data Root 内的链接指向外部」也挡得住；
 * 之后要求是普通文件、大小不超上限。失败抛带稳定 code 的 `Error`，由路由层映射成 HTTP 响应。
 * 本模块不复制、不删除文件；Data Root 的位置由 `packages/db/src/dataRoot.ts` 决定。
 */
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { dataRoot, materializeForProvider } from "@markartland/db";

/** 单个本地媒体文件的默认上限，单位 bytes（100 MiB）；超过按 `local_ref_too_large` 拒绝。 */
export const LOCAL_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/**
 * 绝对路径判定，含 Windows 形态：POSIX 的 `isAbsolute` 认不出 `C:\...`，
 * 而库里可能存着 Windows 机器写入的旧路径，所以在 Linux 上也要拦下来。
 */
function isAbsolutePath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value) || value.startsWith("\\\\");
}

/**
 * 解析一个可信的本地文件，返回 `realpath` 之后的宿主绝对路径。
 *
 * 入参可以是 data-root 相对 ref 或宿主绝对路径（相对 ref 经 `materializeForProvider` 落成绝对路径）。
 * 失败抛 `local_ref_outside_data_root`（解析结果在 Data Root 外，含符号链接跳出）、
 * `local_ref_not_file`（不存在或不是普通文件）、`local_ref_too_large`（超过上限）。
 * `options.maxBytes` 用于按调用方的 provider 限制收紧默认上限，不改变默认值。
 */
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
