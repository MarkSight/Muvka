/**
 * 画布粘贴媒体入项目（D-1102）：一次一个文件，落成媒体版本并在本集挂一行资产、写画布位置。
 *
 * 鉴权与隔离：未登录 401；项目不可见（含他人项目）或分集不属于项目一律 404 `not_found`，不区分原因。
 * 输入：multipart——`episodeId`、`file` 必填；图片必填 `assetType`（character / scene / prop），视频与音频
 * 忽略它；`x`、`y` 世界坐标（有限数）；`baseName` 可选，剪贴板通用文件名时作为本地化资产名基名。
 * 输出 201：`{ nodeId: "as:<assetId>", asset, mediaVersionId, reusedVersion, positions }`。
 * 错误（稳定码，不透内部错误）：400 `invalid_input`（带 `fields`）/ `invalid_multipart` /
 * `unsupported_mime` / `spoofed_mime` / `invalid_filename` / `invalid_asset_type`；413 `payload_too_large` /
 * `file_too_large`；500 `storage_error`。单请求体上限是 `API_MUTATION_MAX_BYTES`（32 MiB），更大的文件前端先拦。
 * 副作用与回滚见 `lib/server/canvasPaste.ts`。
 */
import { currentUserId } from "@/lib/server/auth";
import { type CanvasPasteFailureCode, pasteMediaIntoCanvas } from "@/lib/server/canvasPaste";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readFormDataBody,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

const STATUS_BY_CODE: Record<CanvasPasteFailureCode, number> = {
  not_found: 404,
  invalid_filename: 400,
  unsupported_mime: 400,
  spoofed_mime: 400,
  invalid_asset_type: 400,
  file_too_large: 413,
  storage_error: 500,
};

/** 表单里的坐标：缺失、非数字、非有限数都视为不合法。 */
function parseCoordinate(value: FormDataEntryValue | null): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function POST(request: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  let form: FormData;
  try {
    form = await readFormDataBody(request, API_MUTATION_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }

  const episodeId = form.get("episodeId");
  const file = form.get("file");
  const x = parseCoordinate(form.get("x"));
  const y = parseCoordinate(form.get("y"));
  const fields: string[] = [];
  if (typeof episodeId !== "string" || !episodeId.trim()) fields.push("episodeId");
  if (!(file instanceof File)) fields.push("file");
  if (x === null) fields.push("x");
  if (y === null) fields.push("y");
  if (
    fields.length > 0 ||
    typeof episodeId !== "string" ||
    !(file instanceof File) ||
    x === null ||
    y === null
  ) {
    return NextResponse.json({ error: "invalid_input", fields }, { status: 400 });
  }
  const assetType = form.get("assetType");
  const baseName = form.get("baseName");

  const { db } = serverContext();
  const result = pasteMediaIntoCanvas(db, {
    userId,
    projectId,
    episodeId: episodeId.trim(),
    file: { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) },
    assetType: typeof assetType === "string" ? assetType : undefined,
    baseName: typeof baseName === "string" ? baseName : undefined,
    position: { x, y },
  });
  if (!result.ok) {
    return NextResponse.json({ error: result.code }, { status: STATUS_BY_CODE[result.code] });
  }
  return NextResponse.json(result.value, { status: 201 });
}
