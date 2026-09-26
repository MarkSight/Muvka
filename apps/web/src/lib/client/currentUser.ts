/**
 * 当前用户的客户端唯一 owner：`["me"]` 一个缓存键加完整的 `CurrentUserDto`。
 *
 * 数据通道：`GET /api/auth/me` → `currentUserQueryOptions` → `useCurrentUser`；消费方一律走这个 owner，
 * 页面里不得再写一份 `["me"]` 或自己的窄类型。身份变化只经下面的两个失效函数，不要 clear 整份缓存。
 * 不变量：
 *   1. 401（匿名或会话过期）解析成 `{ user: null }` 而不是抛错，界面按未登录渲染；
 *   2. 其他非 2xx 抛 `me_failed_<status>`，交给 react-query 的 error 态。
 * @see docs/designs/2026-09-13-首页规范与owner回归.md（D-005 当前用户单一 owner、D-006 账户区行为）
 */

import { type QueryClient, useQuery } from "@tanstack/react-query";

/**
 * `/api/auth/me` 的完整用户资料。
 *
 * 覆盖全应用消费到的字段，不再按页面切窄类型：首页与项目页用 `id`/`name`，设置页加 `locale`/`role`，
 * 用量页用 `role`，管理预览用 `canPreview`/`preview`。
 */
export interface CurrentUserDto {
  id: string;
  name: string;
  /** 界面语言；字典只支持 `en`/`zh`/`ja`，其他值按英文渲染。 */
  locale: string;
  /** 角色名，权限判断的取值来源。 */
  role: string;
  /** 是否有权切换管理预览。 */
  canPreview: boolean;
  /** 当前是否处于管理预览态。 */
  preview: boolean;
}

/** `/api/auth/me` 的响应体；`user` 为 null 表示当前没有登录用户。 */
export interface CurrentUserResponse {
  user: CurrentUserDto | null;
}

/**
 * 当前用户的查询选项工厂。
 *
 * 唯一键 `["me"]`，全应用共用一份缓存。401 解析成 `{ user: null }`（匿名是正常结果，不是错误）；
 * 其余非 2xx 抛错。
 */
export function currentUserQueryOptions(): {
  queryKey: string[];
  queryFn: () => Promise<CurrentUserResponse>;
} {
  return {
    queryKey: ["me"],
    queryFn: async (): Promise<CurrentUserResponse> => {
      const res = await fetch("/api/auth/me");
      if (res.status === 401) return { user: null };
      if (!res.ok) throw new Error(`me_failed_${res.status}`);
      return res.json() as Promise<CurrentUserResponse>;
    },
  };
}

/** React hook：{@link currentUserQueryOptions} 的薄封装。 */
export function useCurrentUser() {
  return useQuery(currentUserQueryOptions());
}

/**
 * 从缓存里删掉 `["me"]`，不触发重新请求。
 *
 * 用在要立刻回到匿名态的场合：退出登录（D-006，登录页马上显示未登录）、改密码、会话 token 重签、
 * ID token 刷新。身份原地切换（管理预览开关等）要用 {@link resetIdentityScopedCaches}。
 */
export function clearCurrentUserCache(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: ["me"] });
}

/**
 * 身份相关的缓存失效协议（D-005/F-006）：切换管理预览一类会改服务端投影的操作后，重建用户作用域读模型。
 *
 * 消费方走这里，而不是 `queryClient.clear()` 加整页刷新：
 *   - `["me"]` 用 reset 而不是 invalidate——旧角色/预览态不可能再被读到，正在观察身份的组件原地重取；
 *   - 其余已缓存查询全部 invalidate——挂载中的用户作用域查询（项目、会话、用量…）按新投影重取，
 *     重取期间保留上一次数据，界面不闪白。
 * 返回的 promise 在两个动作都结束后 resolve。
 */
export function resetIdentityScopedCaches(queryClient: QueryClient): Promise<void> {
  const identity = queryClient.resetQueries({ queryKey: ["me"] });
  const dependents = queryClient.invalidateQueries();
  return Promise.all([identity, dependents]).then(() => undefined);
}
