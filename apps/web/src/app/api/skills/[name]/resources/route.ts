/**
 * 一份技能随包资源的清单。
 *
 * 数据通道：技能目录（内置或用户目录）下的 `scripts`/`references`/`assets` → `listSkillResources`
 * → 本路由 → 技能编辑器。
 * 隔离：技能是全局资源，签了会话即可读；写入口在 `resources/[...path]`，只给系统管理员。
 * 边界：只列相对路径与字节数，不读内容。
 */

import { currentUserId } from "@/lib/server/auth";
import { listSkillResources } from "@/lib/server/skills";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ name: string }> };

/**
 * 列出一份技能包内的随包资源。
 *
 * 鉴权与隔离：任意已登录用户；未登录 401 `unauthorized`。
 * 输入：路径参数 `name`。
 * 成功返回 `{ resources }`，每条是 `{ kind, path, size }`：`path` 相对技能目录且固定用 `/` 分隔
 * （Windows 上也是），`size` 单位字节；技能名非法或路径越界 400 `invalid_resource`（带 `message`）；
 * 技能目录不存在时按空列表返回（不是 404）。
 * 无副作用。
 */
export async function GET(_req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { name } = await ctx.params;
  try {
    return NextResponse.json({ resources: listSkillResources(name) });
  } catch (err) {
    return NextResponse.json(
      {
        error: "invalid_resource",
        message: err instanceof Error ? err.message : "Invalid resource",
      },
      { status: 400 },
    );
  }
}
