/**
 * 自动生产策略的读写入口（`settings` 表里 `automation_policy` 一行）。
 *
 * 数据通道：设置页「自动化」区 → 本路由 → `automationPolicy` 读写 owner → `settings`；
 * 生成入口 / worker / 交付断言只读同一份策略，不在这里判断具体门的语义。
 * 鉴权：任意已登录用户（本地优先产品的设备主人）；未登录 401。与「网络代理」不同，本设置
 * 不涉及服务端进程级网络权限，因此不要求系统管理员。
 * 输入：PUT 为 `AutomationPolicyPatchSchema`（`mode` 与 `gates` 的局部补丁；未知键 400）。
 * 输出：`{policy, active}`；`active` 是 `mode === "auto"` 的投影，页面据此显示状态，不自行推导。
 * 幂等：同一补丁重复提交结果相同；写回总是完整 schema 对象。
 */

import { currentUserId } from "@/lib/server/auth";
import {
  type AutomationPolicyPatch,
  automationPolicyView,
  writeAutomationPolicy,
} from "@/lib/server/automationPolicy";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { AutomationGatesSchema, AutomationModeSchema } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 局部更新策略的请求体：只允许总开关与逐门开关，未知键直接拒绝。 */
const PatchBody = z
  .object({
    mode: AutomationModeSchema.optional(),
    gates: AutomationGatesSchema.partial().optional(),
  })
  .strict();

/** 读当前策略与是否自动生产。 */
export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json(automationPolicyView());
}

/**
 * 局部更新策略。
 *
 * 只把请求体里出现的字段交给写 owner；`gates` 内部同样是局部合并，页面切一个门不会重置其它门。
 * 非法输入 400 `invalid_input` 带 `fields`。
 */
export async function PUT(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const patch: AutomationPolicyPatch = {
    ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
    ...(parsed.data.gates ? { gates: parsed.data.gates } : {}),
  };
  const policy = writeAutomationPolicy(patch);
  return NextResponse.json({ policy, active: policy.mode === "auto" });
}
