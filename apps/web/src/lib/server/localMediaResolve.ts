/**
 * 本地媒体读路径的统一闸门：所有要把 Data Root 里的文件交给客户端的路由都走这里。
 *
 * `/api/projects/:projectId/media` 为单文件内联了同样三项检查；批量下载要逐条判定，
 * 所以抽到本模块，避免第二处复制后各自漂移。检查顺序是 realpath → 允许的根 → 项目引用 → 存在且非空。
 * 本模块只判定，不读内容、不改文件。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { materializeForProvider, toDataRef } from "@markartland/db";
import { isProjectMediaRef } from "./mediaPathPolicy";

/** 通过闸门的媒体文件：`path` 是 realpath 后的宿主绝对路径，`size`/`mtimeMs` 供 Range 与缓存头使用。 */
export interface ResolvedLocalMedia {
  /** 宿主文件系统绝对路径（已解析符号链接）。 */
  path: string;
  /** 文件大小，单位 bytes。 */
  size: number;
  /** 最后修改时刻，epoch ms。 */
  mtimeMs: number;
}

/**
 * 返回存储引用指向的磁盘文件；调用方不许读时返回 `null`。
 *
 * `null` 故意覆盖所有拒绝原因——远端 URL、越界尝试、别的项目的引用、文件已删、空文件、目录——
 * 调用方无法把「禁止」和「不存在」区分开，批量操作直接跳过即可，不会泄露另一项目文件的存在性。
 * 先 realpath 再比较允许的根：符号链接指向 Data Root 外时同样落空。
 */
export function resolveLocalMedia(
  ref: string | null | undefined,
  roots: string[],
  projectId: string,
): ResolvedLocalMedia | null {
  if (!ref) return null;
  if (/^(https?:|data:|blob:)/i.test(ref)) return null;
  let full: string;
  try {
    full = realpathSync(materializeForProvider(ref));
  } catch {
    return null;
  }
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) return null;
  try {
    if (!isProjectMediaRef(toDataRef(full), projectId)) return null;
  } catch {
    return null;
  }
  if (!existsSync(full)) return null;
  const stat = statSync(full);
  if (!stat.isFile() || stat.size === 0) return null;
  return { path: full, size: stat.size, mtimeMs: stat.mtimeMs };
}
