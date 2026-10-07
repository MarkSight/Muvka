/**
 * 删除一个 ComfyUI workflow 文件的入口，管理员可用；本地 / 试用发行任意已登录用户可用（与 `../route.ts` 同口径）。
 *
 * 数据通道：管理页 → 本模块 → `systemConfigCommands.deleteComfyWorkflowFile`（硬删 `comfyApiFiles` 行）。
 * 隔离（D-024）：`comfyApiFiles` 没有 userId，是系统级表；管理接口只触达系统行，没有管理员改他人
 * 个人行的旁路。
 * 边界：与同级的 `../route.ts`（列表与导入）同一份数据，本文件只处理删除。
 */
import { requireComfyWorkflowManager } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { deleteComfyWorkflowFile } from "@/lib/server/dataObjects/systemConfigCommands";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ fileId: string }> };

/**
 * 按 id 删除 workflow 文件行。
 *
 * 鉴权：`requireComfyWorkflowManager`，未登录 401 `unauthorized`，服务器发行非管理员或预览态 403 `forbidden`。
 * 输入：路径参数 `fileId`（内容寻址的稳定 id）。
 * 输出：`{ ok: true }`。
 * 幂等：id 不存在时也是空操作并返回 200，`changes` 计数被丢弃。
 * 副作用：硬删该行，不级联清理引用它的模型绑定或任务——删除后按 `comfyui-*:<fileId>` 查 workflow JSON
 * 会查不到；删除前是否有引用检查不在本模块。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const admin = await requireComfyWorkflowManager();
  if (!admin.ok) return admin.response;
  const { fileId } = await ctx.params;
  const { db } = serverContext();
  deleteComfyWorkflowFile(db, fileId);
  return NextResponse.json({ ok: true });
}
