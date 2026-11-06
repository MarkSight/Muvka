/**
 * 当前用户的语音识别模型可用性（D-809）：拉片台词识别与语音输入共用这一个口径。
 *
 * 鉴权与隔离：当前用户；未登录 401 `unauthorized`。
 * 解析：与识别 worker 同一函数 `resolveJobProviderForOwner`（显式个人默认 → 全局默认绑定 → 第一个启用的连接），
 * 只解析不调用、不探测，不产生出站请求；响应不含凭证与连接地址。
 * 分支：个人显式默认指向已停用连接 → 解析抛错 → `available: false`，不静默回退到别的连接；
 * 解析成功但地址不可达仍是 `available: true`，可达性由真实调用的失败码暴露。
 * 副作用：无。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveJobProviderForOwner } from "@/lib/server/workers";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { db } = serverContext();
  try {
    const resolved = resolveJobProviderForOwner(db, userId, "transcription");
    const model = resolved.def.models.find(
      (candidate) =>
        candidate.kind === "transcription" && candidate.modelName === resolved.modelName,
    );
    if (model?.kind !== "transcription") {
      return NextResponse.json({ transcription: { available: false, reason: "no_model" } });
    }
    return NextResponse.json({
      transcription: {
        available: true,
        providerName: resolved.def.name,
        modelName: resolved.modelName,
        responseShape: model.responseShape,
      },
    });
  } catch {
    // 无启用连接、显式默认失效、定义不可见都落在这里：对界面只有「没有可用模型」一种说法。
    return NextResponse.json({ transcription: { available: false, reason: "no_model" } });
  }
}
