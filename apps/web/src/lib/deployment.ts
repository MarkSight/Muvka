/**
 * 是否为本地/试用发行版。
 *
 * 读的是两个 `NEXT_PUBLIC_*` 变量：Next 在编译期把它们字面替换进 bundle（客户端与服务端 bundle 都一样），
 * 所以这是构建常量、不是运行时可改的配置——改发行版必须重新构建。
 * 放在非 server 目录是因为客户端组件也要用；`lib/server/deployment.ts` 只做重导出。
 */
export function isLocalEdition(): boolean {
  return (
    process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT === "local" ||
    process.env.NEXT_PUBLIC_MARKARTLAND_EDITION === "trial"
  );
}
