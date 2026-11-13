import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

// 守卫：web 包测试里的 os.tmpdir() 必须被 vitest 配置重定向到 MUVKA_TEST_TEMP_ROOT 指定的目录。
describe("vitest temp root", () => {
  it("redirects os.tmpdir() into the shared vitest temp root", () => {
    const dir = tmpdir().replaceAll("\\", "/").toLowerCase();
    expect(dir.endsWith("muvka-vitest")).toBe(true);
    expect(process.env.TEMP).toBe(process.env.TMP);
  });
});
