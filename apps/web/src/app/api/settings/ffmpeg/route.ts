/**
 * 本机 ffmpeg/ffprobe 可用性探测入口（设置页的运行时状态展示）。
 *
 * 数据通道：设置页 → 本路由 → `detectFfmpeg()` → 进程内缓存的探测结果。
 * 边界：只探测不安装、不修路径；探测结果不落库，重启进程后重新探测一次。
 * 不变量：一次探测同时验 ffmpeg 与 ffprobe（只验一个会让后面用另一个时报出无关错误）；
 * 任一步失败都归为 `ffmpeg_not_found`，且不重试。
 */

import { currentUserId } from "@/lib/server/auth";
import { detectFfmpeg } from "@/lib/server/ffmpeg";
import { NextResponse } from "next/server";

/**
 * 返回本机 ffmpeg 探测结果。
 *
 * 鉴权与隔离：任意已登录用户（ffmpeg 是本机共享能力，没有项目或用户数据）。
 * 成功返回 `detectFfmpeg()` 的状态对象：可用时带 `version`，不可用时为 `available: false` 与
 * `code: "ffmpeg_not_found"`。两者都是 200，不是错误——探测失败是正常状态，界面据此提示。
 * 错误：未登录返回 401，空 body（与其他设置接口的形状不同）。
 * 副作用：无；首次调用会在进程内缓存探测 Promise，并发调用共享同一次探测。
 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return new NextResponse(null, { status: 401 });
  return NextResponse.json(await detectFfmpeg());
}
