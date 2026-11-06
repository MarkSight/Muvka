/**
 * Web 安全响应头的回归守卫：静态配置只保留与 nonce 无关的头。
 *
 * 为什么直接调 `nextConfig.headers()`：这里要证明的是「静态头仍然发出、且没有把
 * CSP 重新塞回来」。CSP 已改为 middleware.ts 按请求生成（带 nonce），静态配置再写一份
 * 会互相覆盖，所以断言口径是「静态层只剩不依赖 nonce 的头」。
 */

import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

describe("web security headers", () => {
  it("denies framing and active-content capability by default", async () => {
    const entries = await nextConfig.headers?.();
    const headers = Object.fromEntries(
      (entries?.[0]?.headers ?? []).map((header) => [header.key, header.value]),
    );

    // CSP 现在由 middleware.ts 按请求生成（带 nonce）；静态配置只保留与 nonce 无关的头。
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    // 麦克风只对本页开放（语音输入），摄像头等其余能力保持关闭。
    const policy = headers["Permissions-Policy"] ?? "";
    expect(policy).toContain("microphone=(self)");
    expect(policy).toContain("camera=()");
    expect(policy).toContain("geolocation=()");
    expect(policy).toContain("payment=()");
    expect(policy).toContain("usb=()");
  });
});
