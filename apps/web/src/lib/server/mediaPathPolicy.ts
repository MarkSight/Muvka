/**
 * 媒体路径形状、读取授权与 `Range` 头解析。
 *
 * 传进来的都是 data-root 相对引用（`storage/...` 或 `projects/<id>/uploads/...`）。
 * 调用方先按 `allowedMediaRoots` 做 realpath 校验，再用权威版本/持有关系或旧项目真实引用授权。
 * 本模块只读数据库，不读文件系统，也不决定 Data Root 的位置。
 */
import {
  type MuvkaDb,
  assets,
  creationScopes,
  derivedAssets,
  imageFlows,
  mediaAssetMemberships,
  mediaAssetVersions,
  mediaCandidates,
  normalizeStoredRef,
  projects,
  referenceBreakdownShots,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import { and, eq, inArray, like, or } from "drizzle-orm";

/** 闭区间字节范围，单位 bytes，首尾都含；`end` 已按文件大小裁过。 */
export type ByteRange = { start: number; end: number };

/**
 * 纯路径形状判定：生成媒体（`storage/` 前缀）或本项目自己的上传目录，不代表读取权限。
 *
 * 别的项目上传、Data Root 根下的非媒体文件（例如 `muvka.sqlite`）都返回 false。
 * 只做前缀比较，不解析路径；真实路径与符号链接校验由 `resolveLocalMedia` 负责。
 */
export function isProjectMediaRef(dataRef: string, projectId: string): boolean {
  return dataRef.startsWith("storage/") || dataRef.startsWith(`projects/${projectId}/uploads/`);
}

/**
 * 交付成片旁的外挂文件引用：同名 `.srt`（字幕）与 `.sound-credits.txt`（素材署名），由装配 worker 与成片并列写出。
 * 授权（`canReadProjectMediaRef`）与交付页展示（`deliveryArtifactPaths`）共用这一个命名规则。
 */
export function deliverySidecarRefs(outputRef: string): { srt: string; credits: string } {
  const base = outputRef.replace(/\.[^./]+$/, "");
  return { srt: `${base}.srt`, credits: `${base}.sound-credits.txt` };
}

/** 本项目交付成片（时间线 / 合集产物）的外挂文件：只有与某个成片同名的 srt / 署名文件才算。 */
function isDeliverySidecar(db: MuvkaDb, projectId: string, dataRef: string): boolean {
  return db
    .select({ file: mediaCandidates.filePath })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        inArray(mediaCandidates.targetKind, ["delivery_timeline", "delivery_compilation"]),
        eq(mediaCandidates.mediaKind, "video_composite"),
      ),
    )
    .all()
    .some((row) => {
      if (!row.file) return false;
      try {
        const output = normalizeStoredRef(row.file);
        if (!output) return false;
        const sidecars = deliverySidecarRefs(output);
        return dataRef === sidecars.srt || dataRef === sidecars.credits;
      } catch {
        return false;
      }
    });
}

/** 本项目某个拉片镜头的代表帧：只有 `keyframe_ref` 恰好等于该 ref 才算，同目录别的文件不放行。 */
function isBreakdownKeyframe(db: MuvkaDb, projectId: string, dataRef: string): boolean {
  return Boolean(
    db
      .select({ id: referenceBreakdownShots.id })
      .from(referenceBreakdownShots)
      .where(
        and(
          eq(referenceBreakdownShots.projectId, projectId),
          eq(referenceBreakdownShots.keyframeRef, dataRef),
        ),
      )
      .get(),
  );
}

/** 已解析 realpath 的规范 data ref；用户身份必须来自 requireProject 等可信服务端上下文。 */
export function canReadProjectMediaRef(
  db: MuvkaDb,
  input: {
    dataRef: string;
    projectId: string;
    userId: string;
  },
): boolean {
  const { dataRef, projectId, userId } = input;
  if (
    !userId ||
    !db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(eq(projects.id, projectId), eq(projects.userId, userId), eq(projects.deletedAt, 0)),
      )
      .get()
  )
    return false;
  if (!dataRef.startsWith("storage/") && !/^projects\/[^/]+\/uploads\//.test(dataRef)) return false;

  // 现代 ref 走索引；找不到时兼容旧绝对路径。已有版本不能降级成旧字段授权。
  let versions = db
    .select({ id: mediaAssetVersions.id, ownerUserId: mediaAssetVersions.ownerUserId })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.dataRef, dataRef))
    .all();
  if (!versions.length) {
    versions = db
      .select({
        id: mediaAssetVersions.id,
        ownerUserId: mediaAssetVersions.ownerUserId,
        dataRef: mediaAssetVersions.dataRef,
      })
      .from(mediaAssetVersions)
      .where(
        or(
          like(mediaAssetVersions.dataRef, "%:/%"),
          like(mediaAssetVersions.dataRef, "%:\\%"),
          like(mediaAssetVersions.dataRef, "/%"),
          like(mediaAssetVersions.dataRef, "\\\\%"),
        ),
      )
      .all()
      .filter((row) => sameRef(row.dataRef, dataRef));
  }
  if (versions.length) {
    if (versions.some((version) => version.ownerUserId === userId)) return true;
    return Boolean(
      db
        .select({ id: mediaAssetMemberships.id })
        .from(mediaAssetMemberships)
        .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
        .where(
          and(
            inArray(
              mediaAssetMemberships.mediaVersionId,
              versions.map((version) => version.id),
            ),
            eq(mediaAssetMemberships.state, "active"),
            eq(creationScopes.kind, "project"),
            eq(creationScopes.projectId, projectId),
            eq(creationScopes.ownerUserId, userId),
          ),
        )
        .get(),
    );
  }
  // 旧上传路径仍只允许当前项目目录，旧 storage 必须实际出现在本项目媒体字段。
  return (
    isProjectMediaRef(dataRef, projectId) &&
    (legacyProjectRefs(db, projectId).some((ref) => sameRef(ref, dataRef)) ||
      isDeliverySidecar(db, projectId, dataRef) ||
      isBreakdownKeyframe(db, projectId, dataRef))
  );
}

function sameRef(value: string | null | undefined, dataRef: string): boolean {
  try {
    return normalizeStoredRef(value) === dataRef;
  } catch {
    return false;
  }
}

/** 旧模型的媒体列：与项目媒体删除预览同口径；不把任意 JSON/文本当成访问授权。 */
function legacyProjectRefs(db: MuvkaDb, projectId: string): (string | null)[] {
  return [
    ...db
      .select({
        reference: assets.referenceImagePath,
        generated: assets.generatedImagePath,
        file: assets.filePath,
      })
      .from(assets)
      .where(eq(assets.projectId, projectId))
      .all()
      .flatMap((row) => [row.reference, row.generated, row.file]),
    ...db
      .select({
        reference: derivedAssets.referenceImagePath,
        generated: derivedAssets.generatedImagePath,
      })
      .from(derivedAssets)
      .where(eq(derivedAssets.projectId, projectId))
      .all()
      .flatMap((row) => [row.reference, row.generated]),
    ...db
      .select({ references: imageFlows.referenceImagePaths, result: imageFlows.resultImagePath })
      .from(imageFlows)
      .where(eq(imageFlows.projectId, projectId))
      .all()
      .flatMap((row) => [...row.references, row.result]),
    ...db
      .select({ image: storyboards.imagePath, audio: storyboards.audioPath })
      .from(storyboards)
      .where(eq(storyboards.projectId, projectId))
      .all()
      .flatMap((row) => [row.image, row.audio]),
    ...db
      .select({ first: videoTracks.storyboardImagePath, last: videoTracks.lastFrameImagePath })
      .from(videoTracks)
      .where(eq(videoTracks.projectId, projectId))
      .all()
      .flatMap((row) => [row.first, row.last]),
    ...db
      .select({ file: videoCandidates.filePath })
      .from(videoCandidates)
      .where(eq(videoCandidates.projectId, projectId))
      .all()
      .map((row) => row.file),
    ...db
      .select({ file: mediaCandidates.filePath })
      .from(mediaCandidates)
      .where(eq(mediaCandidates.projectId, projectId))
      .all()
      .map((row) => row.file),
  ];
}

/**
 * 解析单个字节范围。`null` 表示请求没带 `Range` 头；`"invalid"` 表示调用方必须回 416，
 * 不能把整个文件当成功响应发下去。
 *
 * 只支持单段 `bytes=`：多段、空值、反向（`20-10`）、起点越界、`-0` 都算无效；
 * `size` 不是正整数时也无效。后缀式 `bytes=-N` 取最后 N 字节，N 超过文件大小时从头开始；
 * 返回的 `end` 一律裁到 `size - 1`，因此区间永远落在文件内。
 */
export function parseSingleByteRangeHeader(
  value: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";

  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  ) {
    return "invalid";
  }

  if (first === null) {
    if (last === null || last <= 0) return "invalid";
    return { start: Math.max(size - last, 0), end: size - 1 };
  }
  if (first >= size) return "invalid";
  const end = last === null ? size - 1 : Math.min(last, size - 1);
  return first <= end ? { start: first, end } : "invalid";
}
