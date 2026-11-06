/**
 * vitest 测试临时目录的唯一来源：把 TEMP / TMP / TMPDIR 指到内存盘或显式配置的根目录，
 * 让测试里所有 `os.tmpdir()` 都落在这里，不读写 C 盘（用户全局规则：vitest 永久禁止读写 C 盘）。
 *
 * 取值顺序：环境变量 `CALLIOPE_TEMP_ROOT` → 本机内存盘 `/tmp/claude/MarkArtLand/vitest-tmp`。
 * 两者都不可用时直接抛错，不回退到系统临时目录——宁可测试起不来，也不悄悄写回 C 盘。
 * 各包的 vitest 配置通过 `test.env` 使用 {@link vitestTempEnv}；`os.tmpdir()` 在每次调用时读取环境变量，
 * 所以在 worker 内设置即可对已有测试生效。
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const RAM_DISK_ROOT = "/tmp/claude/MarkArtLand/vitest-tmp";

/** 解析测试临时根目录并确保存在；不可用时抛错。 */
export function resolveVitestTempRoot(env = process.env) {
  const explicit = env.CALLIOPE_TEMP_ROOT?.trim();
  const root = explicit ? join(explicit, "muvka-vitest") : existsSync("R:/") ? RAM_DISK_ROOT : null;
  if (!root) {
    throw new Error(
      "vitest 临时目录不可用：请设置 CALLIOPE_TEMP_ROOT，或挂载 R: 内存盘；不回退到系统临时目录。",
    );
  }
  mkdirSync(root, { recursive: true });
  return root;
}

/** 供 vitest `test.env` 使用的临时目录环境变量。 */
export function vitestTempEnv(env = process.env) {
  const root = resolveVitestTempRoot(env);
  return { TEMP: root, TMP: root, TMPDIR: root };
}
