/**
 * 系统管理员的唯一授权入口：角色、管理员预览开关与发行版三处一起判定。
 *
 * 数据通道：`app/api/admin/*`、`app/api/providers/*`、`app/api/settings/*` 等管理路由 → 本模块 →
 * `auth.ts` 的当前用户 + `mal_admin_preview` cookie。
 * 边界：本模块只回答「是不是管理员」，不限制查询范围；隔离靠各路由自己限定——凭证与模型绑定类管理
 * 接口只触达 `userId IS NULL` 的系统行，管理员没有触碰他人个人行的旁路。
 */

import { isLocalEdition } from "@/lib/deployment";
import type { users } from "@muvka/db";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { currentUser } from "./auth";

/** 管理员预览开关的 cookie 名；值为 `1` 表示正在以普通用户视角预览。 */
export const ADMIN_PREVIEW_COOKIE = "mal_admin_preview";

/** 授权结果：`ok: false` 时 `response` 是可直接原样返回的 401/403 响应。 */
export type SystemAdminAuthorization =
  | { ok: true; user: typeof users.$inferSelect }
  | { ok: false; response: NextResponse };

/**
 * 判定系统管理员权限：必须有会话（否则 401）；角色必须是 `admin`，且不在预览态、不是本地发行版
 * （否则 403）。
 *
 * 三条都是必要条件：`mal_admin_preview` cookie 由管理员主动开启，管理接口在预览态一律拒绝，
 * 不只是前端隐藏入口；本地/试用发行没有服务端可信边界，所以永不承认管理员。
 * `preview` 由调用方从 cookie 读出后传入，本函数只做判定，不读请求上下文。
 */
export function authorizeSystemAdmin(
  user: typeof users.$inferSelect | null,
  preview = false,
): SystemAdminAuthorization {
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "unauthorized" }, { status: 401 }),
    };
  }
  if (user.role !== "admin" || preview || isLocalEdition()) {
    return {
      ok: false,
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    };
  }
  return { ok: true, user };
}

/**
 * 从当前会话与管理员预览 cookie 取一次授权结果；调用方只需把 `response` 原样返回。
 *
 * 会读 `cookies()` 与当前用户，因此只能在请求上下文里调用。它只回答「是不是管理员」，
 * 不限制查询范围——凭证与模型绑定类接口仍需各自加上系统行条件。
 */
export async function requireSystemAdmin(): Promise<SystemAdminAuthorization> {
  return authorizeSystemAdmin(
    await currentUser(),
    (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1",
  );
}

/**
 * 判定 ComfyUI workflow 文件的管理权限（仅 `app/api/comfy-files/*` 使用）：服务器发行沿用
 * `authorizeSystemAdmin`；本地 / 试用发行没有管理员概念，任意已登录用户都可管理。
 *
 * 这是产品决策的窄放宽（D-110）：本地与服务器的 ComfyUI 能力重复，本地需要自行导入工作流。
 * 不改 `authorizeSystemAdmin` 的语义，其它管理路由在本地发行依旧一律 403；预览 cookie 在本地发行无意义，忽略。
 */
export function authorizeComfyWorkflowManager(
  user: typeof users.$inferSelect | null,
  preview = false,
): SystemAdminAuthorization {
  if (isLocalEdition() && user) return { ok: true, user };
  return authorizeSystemAdmin(user, preview);
}

/** 从当前会话取一次 workflow 文件管理授权；与 `requireSystemAdmin` 同样只能在请求上下文里调用。 */
export async function requireComfyWorkflowManager(): Promise<SystemAdminAuthorization> {
  return authorizeComfyWorkflowManager(
    await currentUser(),
    (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1",
  );
}

/**
 * 判定出站网络设置（代理）的管理权限（仅 `app/api/settings/network/*` 使用）：服务器多用户部署沿用
 * `authorizeSystemAdmin`；本地 / 试用发行里已登录用户就是设备主人，任意已登录用户都可读写与测试。
 *
 * 这是产品决策的窄放宽（出站网络代理设计 U-901）：本地发行没有管理员概念，代理却是本机用户最常需要的设置。
 * 不改 `authorizeSystemAdmin` 的语义，其它管理路由在本地发行依旧一律 403；预览态在本地发行无意义，忽略。
 */
export function authorizeNetworkSettingsManager(
  user: typeof users.$inferSelect | null,
  preview = false,
): SystemAdminAuthorization {
  if (isLocalEdition() && user) return { ok: true, user };
  return authorizeSystemAdmin(user, preview);
}

/** 从当前会话取一次出站网络设置授权；只能在请求上下文里调用。 */
export async function requireNetworkSettingsManager(): Promise<SystemAdminAuthorization> {
  return authorizeNetworkSettingsManager(
    await currentUser(),
    (await cookies()).get(ADMIN_PREVIEW_COOKIE)?.value === "1",
  );
}
