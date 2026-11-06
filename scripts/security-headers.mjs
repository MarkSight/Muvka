/**
 * Web 应用的静态安全响应头，由 `apps/web/next.config.ts` 的 `headers()` 读取。
 *
 * CSP 需要按请求生成 nonce，已改由 middleware 逐请求下发，这里只留与 nonce 无关的头。
 * 这些头是浏览器侧的兜底，不替代路由内的鉴权与输入校验。
 */

/**
 * 返回 Next.js 的 `headers()` 配置。
 *
 * `source` 是 URL 路由模式（不是宿主文件系统路径），`/:path*` 覆盖应用全部路径。
 * 每个头防的输入：
 *   - `X-Content-Type-Options`：用户上传的媒体与静态资源被按内容嗅探成 HTML/脚本执行；
 *   - `X-Frame-Options`：第三方页面把界面嵌进 iframe 做点击劫持；
 *   - `Referrer-Policy`：跳转外链时把来源地址（含本地端口与项目路径）带给对方；
 *   - `Permissions-Policy`：页面不需要相机、定位、支付、USB，全部关闭；麦克风只对本页开放（语音输入），内嵌内容仍不可用。
 */
export function securityHeadersConfig() {
  return [
    {
      source: "/:path*",
      headers: [
        // 逐请求的 nonce CSP 在 middleware 里下发，这里只剩不依赖 nonce 的静态头。
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "no-referrer" },
        {
          key: "Permissions-Policy",
          value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()",
        },
      ],
    },
  ];
}
