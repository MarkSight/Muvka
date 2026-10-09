/**
 * ComfyUI workflow 文件的列表与导入入口，服务器发行仅系统管理员可用，本地 / 试用发行任意已登录用户可用。
 *
 * 数据通道：管理页 → 本模块（导入并校验 JSON）→ `systemConfigCommands` 落 `comfyApiFiles` 行 →
 * `comfyAdapt` 在后台适配并回写 `status`（`adapting` → `ready` | `failed`）→ 管理页轮询 GET。
 * 隔离（D-024）：`comfyApiFiles` 无 userId，是系统级表；没有管理员改他人个人行的旁路。
 * 幂等：id 由「种类 + 名字 + JSON」内容寻址，重复导入同一 workflow 复用原行并重跑适配，不会另起 id
 * 把已冻结的请求指丢（D-004）。
 */
import { requireComfyWorkflowManager } from "@/lib/server/adminGuard";
import { adaptComfyWorkflow } from "@/lib/server/comfyAdapt";
import { comfyWorkflowGenerationFamily } from "@/lib/server/comfyWorkflowFamilies";
import { serverContext } from "@/lib/server/context";
import {
  createComfyWorkflowFile,
  failComfyWorkflowFile,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { comfyApiFiles } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 列出全部 workflow 文件，新的在前。
 *
 * 鉴权：`requireComfyWorkflowManager`，未登录 401 `unauthorized`；服务器发行下非管理员或预览态 403 `forbidden`。
 * 输入：无。
 * 输出：`{ files }`，每行含 `id` / `name` / `kind` / `status` / `errorReason` / `createdAt` /
 * `generationFamily`（生成模型族标注，null = 未登记族的个人工作流，判定 owner 见
 * `lib/server/comfyWorkflowFamilies.ts`；资产清单工具条的族折叠与已退役工作流隐藏按它消费）；
 * 刻意不带 `json` 与 `meta`（大字段只留给适配与执行侧读）。
 * 副作用：无。
 */
export async function GET() {
  const admin = await requireComfyWorkflowManager();
  if (!admin.ok) return admin.response;
  const { db } = serverContext();
  const files = db
    .select({
      id: comfyApiFiles.id,
      name: comfyApiFiles.name,
      kind: comfyApiFiles.kind,
      status: comfyApiFiles.status,
      errorReason: comfyApiFiles.errorReason,
      createdAt: comfyApiFiles.createdAt,
    })
    .from(comfyApiFiles)
    .orderBy(desc(comfyApiFiles.createdAt))
    .all();
  return NextResponse.json({
    files: files.map((file) => ({
      ...file,
      generationFamily: comfyWorkflowGenerationFamily(file.id),
    })),
  });
}

const Body = z.object({
  name: z.string().min(1),
  /** 种类按主输出媒体记：image、video（可能含音频）或 audio。 */
  kind: z.enum(["image", "video", "audio"]),
  /** API 格式的 workflow JSON 原文，落库保留原文；解析失败由路由返回 400。 */
  json: z.string().min(2),
});

/**
 * 导入一个（或多个）ComfyUI API 格式 workflow 文件。
 *
 * 鉴权：`requireComfyWorkflowManager`（未登录 401；服务器发行下非管理员或预览态 403）。
 * 输入：body 为 `Body`（本文件内定义，不导出）。`json` 只做一次 `JSON.parse` 形状检查，不做协议校验
 * ——合法性交给后台适配技能。
 * 输出：`{ file }`，新建或复用的行，且不带 `json`（避免把整份 workflow 回灌给浏览器）。
 * 错误：400 `invalid_input`（附 `fields`）；`json` 解析失败 400 `invalid_workflow_json`。
 * 副作用：插入或复用一行 `comfyApiFiles`（状态先置 `adapting`），发起后台适配后立即返回、不等结果；
 * 适配失败时把行置 `failed` 并写 `errorReason`，由界面轮询 GET 看结果。
 */
export async function POST(req: Request) {
  const admin = await requireComfyWorkflowManager();
  if (!admin.ok) return admin.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    JSON.parse(parsed.data.json);
  } catch {
    return NextResponse.json({ error: "invalid_workflow_json" }, { status: 400 });
  }
  const { db } = serverContext();
  const file = createComfyWorkflowFile(db, parsed.data);
  // 后台技能：检查、适配、登记 workflow。发起后即返回，结果通过行上的
  // status（ready | failed）回写，界面靠轮询拿。
  void adaptComfyWorkflow(db, file.id).catch(() => {
    failComfyWorkflowFile(db, file.id, "adaptation crashed");
  });
  return NextResponse.json({ file: { ...file, json: undefined } });
}
