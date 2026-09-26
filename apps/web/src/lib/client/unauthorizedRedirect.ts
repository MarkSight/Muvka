/**
 * 401（未登录或会话失效）后的登录跳转 owner。
 *
 * 数据通道：`lib/client/productionRuns` 的 `apiFetch` 在收到 401 响应时调用；终态与 `AccountDock`
 * 的登出口径一致——回登录页，内存查询缓存（含 `currentUser.ts` 的 `["me"]` 身份查询）随之丢弃。
 * 边界：这里只负责跳转判定，不清缓存、不发请求、不重试。
 * 不变量：已在 `/login` 下不重跳，登录页自身的 401 不会造成跳转循环。
 * 为什么是整页 `replace` 而不是 `router.replace` + `clearCurrentUserCache`：lib 层拿不到
 * QueryClient 与 router 句柄，不为此新造全局注册点（INV-1）；整页导航把整个 React 树和
 * QueryClient 缓存一起丢弃，与「清身份缓存 + 清用户态缓存 + 跳登录页」的终态相同，且
 * `replace` 不新增历史条目，返回键不会退回失效会话的页面。
 */

/** 只用到 `pathname` 与 `replace`，收窄成结构类型后测试可以传假对象。 */
type NavigableLocation = {
  pathname: string;
  replace(path: string): void;
};

/** 会话失效回登录页；`pathname` 已在 `/login` 下时是 no-op。 */
export function redirectToLogin(location: NavigableLocation): void {
  if (location.pathname.startsWith("/login")) return;
  location.replace("/login");
}
