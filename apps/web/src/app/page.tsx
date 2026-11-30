"use client";

/**
 * 应用首页：创建入口。
 *
 * 只挂载 `CreationHomeShell`，响应式布局、会话栏与中央工作区都由它负责；项目管理仍从 `/projects`
 * 进，本文件不取数据也不做路由判断。
 *
 * （D-001）
 */

import { CreationHomeShell } from "@/components/home/CreationHomeShell";

/** 首页组件：渲染创建外壳，本文件没有状态与请求。 */
export default function CreationHomePage() {
  return <CreationHomeShell />;
}
