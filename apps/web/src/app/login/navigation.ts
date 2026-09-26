/** 只用到 `replace` 一个方法，收窄成结构类型后测试可以传假对象。 */
type LoginLocation = {
  replace(path: string): void;
};

/**
 * 登录或注册成功后回到首页。
 *
 * 用整页跳转（`replace`）而不是客户端路由，让新会话的 cookie 与 RSC 数据从零加载；同时把
 * 登录页从历史记录里换掉，按返回不会退回已登录状态的登录表单。
 * 副作用：导航到 `/`。由 `apps/web/src/app/login/navigation.test.ts` 锁定跳转目标。
 */
export function completeLoginNavigation(location: LoginLocation): void {
  location.replace("/");
}
