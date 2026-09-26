import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * CSP 的源码级 tripwire：策略由 `middleware.ts` 随响应头发出，而 middleware 在测试里无法导入
 * （需要 Next 请求上下文），所以直接读源码文本。
 *
 * 为什么不做运行时断言：拿不到真实响应头，而这里要锁的两个失败方向都发生在构建配置里——
 *  - 送给线上时无条件放行 eval（把 unsafe-eval 写进 `script-src`）：这条策略本来靠
 *    `'strict-dynamic'` 加请求级 nonce 收紧，无条件放行等于把它悄悄让掉；
 *  - 反过来在开发态去掉放行：Next 的 dev server 用 eval 跑 HMR 运行时，去掉后 React 不水合，
 *    页面看着正常但所有控件都没反应。
 * 来源：`docs/fixlog/20260806-全系统流程与逻辑缺陷清查修复.md`。
 *
 * 对被扫文件 `middleware.ts` 的要求：含 `script-src` 的那一行不得出现 eval 放行字样（注释里也不行），
 * 全文只允许保留 `NODE_ENV` 守卫那一处 `unsafe-eval` 常量；否则本测试的计数与正则断言会失败。
 */
const MIDDLEWARE = readFileSync(
  fileURLToPath(new URL("../../middleware.ts", import.meta.url)),
  "utf8",
);

describe("content security policy", () => {
  it("keeps the nonce + strict-dynamic script policy", () => {
    const scriptSrc = MIDDLEWARE.split("\n").find((line) => line.includes("script-src"));
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).toContain("nonce-${nonce}");
    // 只有 style-src 才刻意允许 inline。
    expect(scriptSrc).not.toContain("unsafe-inline");
  });

  it("gates the eval allowance on a non-production build", () => {
    const evalLines = MIDDLEWARE.split("\n").filter((line) => line.includes("unsafe-eval"));
    expect(evalLines).toHaveLength(1);
    // 唯一的出现必须是那处 `NODE_ENV` 守卫常量，绝不能是 script-src 模板里的字面量。
    expect(evalLines[0]).toMatch(/process\.env\.NODE_ENV === "production"/);
    expect(MIDDLEWARE).not.toMatch(/script-src[^`\n]*unsafe-eval/);
  });
});
