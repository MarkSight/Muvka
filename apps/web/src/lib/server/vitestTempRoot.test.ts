import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

// 守卫：web 包测试里的 os.tmpdir() 必须被 vitest 配置重定向到内存盘或 CALLIOPE_TEMP_ROOT，不得落在 C 盘。
describe("vitest temp root", () => {
  it("redirects os.tmpdir() away from the system temp directory", () => {
    const dir = tmpdir().replaceAll("\\", "/").toLowerCase();
    expect(dir.startsWith("c:")).toBe(false);
    expect(dir.endsWith("vitest-tmp") || dir.endsWith("muvka-vitest")).toBe(true);
    expect(process.env.TEMP).toBe(process.env.TMP);
  });
});
