import { defineConfig } from "vitest/config";
import { vitestTempEnv } from "../../scripts/vitest-temp-root.mjs";

// 测试里的 os.tmpdir() 统一落在 MUVKA_TEST_TEMP_ROOT 指定的目录（见 scripts/vitest-temp-root.mjs）。
export default defineConfig({
  test: {
    env: vitestTempEnv(),
  },
});
