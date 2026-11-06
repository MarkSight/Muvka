/**
 * 媒体版本的兼容预览（D-1118）：与项目媒体的 `media/compat` 同构，授权换成版本可见性。
 *
 * 可见性 = 自己是 owner，或在某个有效作用域里有 active membership（与 `media-versions/[id]` 同一口径）；
 * 不可见与不存在统一 404。任务归属按私有域口径：`projectId = ""` + 版本对应的创建域（D-022）。
 * 被 `taskCreationPolicy.test.ts` 按源码扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { serveLocalFile } from "@/lib/server/localFileResponse";
import {
  assessCompatPreview,
  findCompatPreviewForSource,
  queueCompatPreview,
  visibleVersionScope,
} from "@/lib/server/mediaCompat";
import { allowedMediaRoots } from "@/lib/server/storage";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { materializeForProvider, mediaAssetVersions } from "@muvka/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ id: string }> };

/** 版本行 + 可见性 + 文件事实；任何一步不满足都返回错误码（按 401 / 404 处理）。 */
async function resolveVersion(id: string) {
  const userId = await currentUserId();
  if (!userId) return { ok: false as const, error: "unauthorized" as const };
  const { db } = serverContext();
  const version = db
    .select({
      id: mediaAssetVersions.id,
      dataRef: mediaAssetVersions.dataRef,
      ownerUserId: mediaAssetVersions.ownerUserId,
    })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, id))
    .get();
  if (!version) return { ok: false as const, error: "not_found" as const };
  const visibility = visibleVersionScope(db, userId, version);
  if (!visibility.visible) return { ok: false as const, error: "not_found" as const };
  let full: string;
  try {
    full = realpathSync(materializeForProvider(version.dataRef));
  } catch {
    return { ok: false as const, error: "not_found" as const };
  }
  if (!allowedMediaRoots(db).some((root) => full === root || full.startsWith(root + sep))) {
    return { ok: false as const, error: "not_found" as const };
  }
  const stat = existsSync(full) ? statSync(full) : null;
  if (!stat?.isFile()) return { ok: false as const, error: "not_found" as const };
  return {
    ok: true as const,
    source: { full, dataRef: version.dataRef, size: stat.size, mtimeMs: stat.mtimeMs },
    scope: visibility.scope,
  };
}

function failure(error: "unauthorized" | "not_found") {
  return NextResponse.json({ error }, { status: error === "unauthorized" ? 401 : 404 });
}

/**
 * 评估并按需入队。成功 200：`{ status: "ready" | "not_needed" | "unavailable" }`；
 * 需要且未生成 202：`{ status: "queued", taskId }`。错误：401 `unauthorized`；404 `not_found`。
 */
export async function POST(_req: Request, ctx: Params) {
  const { id } = await ctx.params;
  const resolved = await resolveVersion(id);
  if (!resolved.ok) return failure(resolved.error);
  const { db, taskCenter } = serverContext();
  const assessment = await assessCompatPreview(db, resolved.source);
  if (assessment.status !== "needed") return NextResponse.json({ status: assessment.status });
  assertTaskEntrypoint("media_compat_preview", "page_route");
  const queued = queueCompatPreview(
    taskCenter,
    { scope: resolved.scope },
    { cacheKey: assessment.cacheKey, kind: assessment.kind, sourceRef: resolved.source.dataRef },
  );
  return NextResponse.json({ status: "queued", taskId: queued.taskId }, { status: 202 });
}

/** 读取已生成的副本；错误：401；404 `not_found`；404 `preview_not_ready`。 */
export async function GET(req: Request, ctx: Params) {
  const { id } = await ctx.params;
  const resolved = await resolveVersion(id);
  if (!resolved.ok) return failure(resolved.error);
  const preview = findCompatPreviewForSource(serverContext().db, resolved.source);
  if (!preview) return NextResponse.json({ error: "preview_not_ready" }, { status: 404 });
  return serveLocalFile(preview.path, preview.size, preview.mtimeMs, req);
}
