/**
 * 视频原生音频策略入口（设置页「视频原生音频」开关）。
 *
 * 数据通道：设置页 → 本路由 → `videoAudioPolicy` → `settings` 表；`workers.ts` 生成视频时读取。
 * 边界：全局一份；`mute` 只影响此后新生成的视频，已入库的视频不改。
 */

import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  VIDEO_NATIVE_AUDIO_POLICIES,
  readVideoNativeAudioPolicy,
  writeVideoNativeAudioPolicy,
} from "@/lib/server/videoAudioPolicy";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 读当前策略。鉴权：系统管理员（未登录 401、非管理员 403）。成功返回 `{ policy }`。 */
export async function GET() {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  return NextResponse.json({ policy: readVideoNativeAudioPolicy(serverContext().db) });
}

const Body = z.object({ policy: z.enum(VIDEO_NATIVE_AUDIO_POLICIES) }).strict();

/** 写策略。非法输入 400 `invalid_input`；成功返回 `{ policy }`，重复提交幂等。 */
export async function PUT(req: Request) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  return NextResponse.json({
    policy: writeVideoNativeAudioPolicy(serverContext().db, parsed.data.policy),
  });
}
