import { defineConfig } from "vitest/config";
import { vitestTempEnv } from "../../scripts/vitest-temp-root.mjs";

// 测试里的 os.tmpdir() 统一落在内存盘或 CALLIOPE_TEMP_ROOT，不读写 C 盘（见 scripts/vitest-temp-root.mjs）。
export default defineConfig({
  test: {
    env: vitestTempEnv(),
  },
});
