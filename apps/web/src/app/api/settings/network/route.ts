/**
 * 出站网络设置（代理）的读写入口：设置页「通用 → 网络代理」块。
 *
 * 数据通道：设置页 → 本路由 → `saveOutboundNetworkSettings`（写 `settings` 表 `outbound_network` 行与密钥文件）/
 * `readOutboundNetworkStored`（读）；保存成功后命令自己发布新的有效配置，后续出站请求立即生效。
 * 鉴权：`requireNetworkSettingsManager`——本地 / 试用发行任意已登录用户（设备主人），服务器多用户部署要求系统管理员；
 * 未登录 401，非管理员 / 预览态 403。变更请求照常经 middleware 校验。没有 Agent 入口（全局配置，不进项目工具表）。
 * 不变量：密码永不回显——GET 只回掩码与 `passwordSet`，PUT 的任何响应（含 400 / 409）都不含提交的值；
 * 系统代理快照只含 `hasAuth`，环境变量里的凭证不出服务端。
 * 错误：400 `invalid_input` + `fields`（`path` + 码，含逐行直连规则错误 `bypass.<index>`）；
 * 409 `version_conflict` + `currentRevision`。
 * @see docs/designs/2026-11-05-出站网络代理.md D-909
 */
import { requireNetworkSettingsManager } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { saveOutboundNetworkSettings } from "@/lib/server/dataObjects/systemConfigCommands";
import {
  forceRefreshSystemProxy,
  readOutboundNetworkStored,
  toOutboundNetworkView,
} from "@/lib/server/outboundNetworkSettings";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

/** 内置直连展示常量：这些目标永远不经代理（出站网络代理设计 D-904 R1～R3）。 */
const BUILTIN_DIRECT = [
  "localhost",
  "*.localhost",
  "<private-and-loopback-addresses>",
  "<local>",
] as const;

/**
 * 读取当前设置、系统代理快照与内置直连清单。
 *
 * 系统快照每次强制读一次（子进程带 3 秒超时）；读不到时 `system` 为 `{ readError }`，设置页据此提示。
 * 副作用：无持久化写入。
 */
export async function GET() {
  const auth = await requireNetworkSettingsManager();
  if (!auth.ok) return auth.response;
  const { db } = serverContext();
  const snapshot = await forceRefreshSystemProxy();
  return NextResponse.json({
    settings: toOutboundNetworkView(readOutboundNetworkStored(db)),
    system: snapshot === "unreadable" ? { readError: "system_proxy_unreadable" } : snapshot,
    builtinDirect: BUILTIN_DIRECT,
  });
}

/**
 * 保存设置（带 `expectedRevision` 的乐观并发）。
 *
 * 输入：`OutboundNetworkSaveSchema`（命令内校验）；`custom.password` 缺省 / 空串 / 掩码表示保留已存密码，
 * `clearPassword` 显式清除。成功返回 `{ settings }`（视图，无密码）。
 * 副作用：写设置行与密钥文件、清理旧密钥引用、发布新的有效配置。重放同一请求会因 revision 已前进得到 409。
 */
export async function PUT(req: Request) {
  const auth = await requireNetworkSettingsManager();
  if (!auth.ok) return auth.response;
  const body = await readJsonBodyOrNull(req);
  if (body === null || typeof body !== "object") {
    return NextResponse.json({ error: "invalid_input", fields: [] }, { status: 400 });
  }
  const result = saveOutboundNetworkSettings(
    serverContext().db,
    body as Parameters<typeof saveOutboundNetworkSettings>[1],
    auth.user.id,
  );
  if (result.ok) return NextResponse.json({ settings: result.value.settings });
  const details = (result.details ?? {}) as { fields?: unknown; currentRevision?: unknown };
  if (result.code === "invalid_input") {
    return NextResponse.json(
      { error: "invalid_input", fields: details.fields ?? [] },
      { status: 400 },
    );
  }
  if (result.code === "version_conflict") {
    return NextResponse.json(
      { error: "version_conflict", currentRevision: details.currentRevision },
      { status: 409 },
    );
  }
  return NextResponse.json({ error: result.code }, { status: domainErrorStatus(result.code) });
}
