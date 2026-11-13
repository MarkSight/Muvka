/**
 * vitest 测试临时目录的唯一来源：把 TEMP / TMP / TMPDIR 指到一个可配置的根目录，
 * 让测试里所有 `os.tmpdir()` 都落在这里，测试产物集中、可整体清理。
 *
 * 取值顺序：环境变量 `MUVKA_TEST_TEMP_ROOT` → 系统临时目录；两种情况下实际根目录都是其下的 `muvka-vitest`。
 * 想把测试写盘限制在某个盘（例如内存盘）时，设置 `MUVKA_TEST_TEMP_ROOT` 即可。
 * 各包的 vitest 配置通过 `test.env` 使用 {@link vitestTempEnv}；`os.tmpdir()` 在每次调用时读取环境变量，
 * 所以在 worker 内设置即可对已有测试生效。
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 解析测试临时根目录并确保存在。 */
export function resolveVitestTempRoot(env = process.env) {
  const explicit = env.MUVKA_TEST_TEMP_ROOT?.trim();
  const root = join(explicit || tmpdir(), "muvka-vitest");
  mkdirSync(root, { recursive: true });
  return root;
}

/** 供 vitest `test.env` 使用的临时目录环境变量。 */
export function vitestTempEnv(env = process.env) {
  const root = resolveVitestTempRoot(env);
  return { TEMP: root, TMP: root, TMPDIR: root };
}
