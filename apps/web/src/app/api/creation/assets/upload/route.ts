/**
 * 创作首页的用户上传入口：把上传文件落成不可变的媒体版本，并挂到私人或项目作用域。
 *
 * 数据通道：首页 composer → 本模块（逐文件校验）→ `storage.storeBytes` 落盘 →
 * `mediaVersionCommands.materializeMediaVersion`（按内容复用已有版本行）→ `ensureScopeMembership`
 * 挂到作用域 → 客户端按 `versions` 里每项的状态渲染。
 * 不变量：媒体版本不可变，落盘后的字节归版本行所有；版本按内容去重（同一 owner 下 sha256 +
 * byteLength + mediaType 命中已有行就复用，同一份字节只留一个文件）。
 * 边界：本模块只建版本与成员关系，不做转码、不读回内容；预览与入项目走媒体版本路由。
 */
import { createHash } from "node:crypto";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveCreationScope } from "@/lib/server/dataObjects/creationThreadCommands";
import {
  ensureScopeMembership,
  materializeMediaVersion,
} from "@/lib/server/dataObjects/mediaVersionCommands";
import { requireProject } from "@/lib/server/guard";
import { matchesDeclaredMediaType } from "@/lib/server/mediaSignature";
import { RequestBodyError, readFormDataBody } from "@/lib/server/requestSecurity";
import { type StorageCategory, discardStoredFile, storeBytes } from "@/lib/server/storage";
import { type CreationScopeSelection, MAX_GENERATED_MEDIA_BYTES } from "@markartland/shared";
import { NextResponse } from "next/server";

/** 单次请求的文件数上限；超出即拒绝整批，不做部分处理。 */
const MAX_FILES = 10;
/** 单个视频文件上限，单位 bytes（500 MiB）；超过的条目单独标 `file_too_large`。 */
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
/** 单张图片或单个音频上限，单位 bytes（50 MiB）。 */
const MAX_IMAGE_AUDIO_BYTES = 50 * 1024 * 1024;

/** 允许的 MIME 到媒体种类映射；不在表里的类型按 `unsupported_mime` 拒绝。 */
const MIME_KIND = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/mpeg": "audio",
  "audio/wav": "audio",
  "audio/mp4": "audio",
  "audio/ogg": "audio",
} as const;

type MediaKind = (typeof MIME_KIND)[keyof typeof MIME_KIND];

/** 单文件成功：返回媒体版本 id 与展示用的原始文件名。 */
export interface UploadResultOk {
  id: string;
  name: string;
  /** 原始上传字节数，单位 bytes（不是落盘后的大小）。 */
  size: number;
  /** 上传时声明的 MIME。 */
  type: string;
  mediaKind: MediaKind;
  /** true = 内容与已有版本相同，复用了旧版本行与文件，没有新增磁盘占用。 */
  reused: boolean;
}

/** 单文件失败：`name` 回带原始文件名，便于前端标出是哪一条。 */
export interface UploadResultError {
  error:
    | "unsupported_mime"
    | "spoofed_mime"
    | "file_too_large"
    | "invalid_filename"
    | "storage_error";
  name: string;
}

/** 一个上传文件的结果：成功或失败，二者靠有没有 `error` 字段区分。 */
export type UploadResult = UploadResultOk | UploadResultError;

/**
 * 校验文件名：非空、≤255 字符、不含路径分隔符与控制字符。
 *
 * 只判形态，不改写名字；真正的落盘路径由 `storage` owner 生成，不采用用户给的名字。
 */
function validFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control-char check for filename safety
    !/[\u0000-\u001f\u007f]/.test(name)
  );
}

/** 媒体种类到 storage 分类目录的映射；落盘路径由 `storage` owner 决定。 */
function storageCategory(kind: MediaKind): StorageCategory {
  return kind === "image" ? "images" : kind === "video" ? "videos" : "audio";
}

/**
 * 从表单里读上传目标作用域：`scopeKind` 缺省按 `private`。
 *
 * 只解释输入，不判授权（作用域归属由 `resolveCreationScope` 与 `requireProject` 负责）；
 * `scopeKind=project` 却没有 `projectId` 时返回 null，由调用方回 400 `invalid_scope`。
 */
function parseScope(form: FormData): CreationScopeSelection | null {
  const kind = String(form.get("scopeKind") ?? "private");
  if (kind === "private") return { kind: "private" };
  const projectId = String(form.get("projectId") ?? "").trim();
  if (kind === "project" && projectId) return { kind: "project", projectId };
  return null;
}

/**
 * 接收 multipart 上传，逐个文件落成媒体版本并挂到作用域。
 *
 * 鉴权与隔离：`currentUserId`，未登录 401 `unauthorized`；项目作用域再经 `requireProject`，
 * 非本人或已删项目 404 `not_found`；私人作用域按登录用户解析。
 * 输入：multipart 表单——`files`（1..10 个）、`scopeKind`、项目作用域的 `projectId`。
 * 输出：`{ versions }`，与上传文件等长；每项要么是成功版本，要么是带 `name` 的错误项。
 * 单文件的 MIME、大小、文件名与真实字节类型问题不会让整个请求失败，只有整批级别的错误才回 HTTP 错误。
 * 错误：401 `unauthorized`；413 `payload_too_large`（`content-length` 超过
 * `MAX_GENERATED_MEDIA_BYTES`）；400 的 `invalid_multipart` / `invalid_scope` / `invalid_file_count`
 * / `too_many_files`，或 `RequestBodyError` 原样透传的 code；404 `not_found`；作用域解析失败时
 * 404 或 500。
 * 副作用：按内容新建或复用媒体版本行、写文件、建作用域成员关系；幂等——同一份内容重复上传复用
 * 已有版本（`reused: true`），不会产生第二个版本 id 或第二份字节。
 */
export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (!Number.isNaN(contentLength) && contentLength > MAX_GENERATED_MEDIA_BYTES) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  }
  let form: FormData;
  try {
    form = await readFormDataBody(request, MAX_GENERATED_MEDIA_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }

  const scopeSelection = parseScope(form);
  if (!scopeSelection) return NextResponse.json({ error: "invalid_scope" }, { status: 400 });
  if (scopeSelection.kind === "project" && !(await requireProject(scopeSelection.projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const rawFiles = form.getAll("files");
  const files = rawFiles.filter((value): value is File => value instanceof File);
  if (files.length === 0 || files.length !== rawFiles.length) {
    return NextResponse.json({ error: "invalid_file_count" }, { status: 400 });
  }
  if (files.length > MAX_FILES) {
    return NextResponse.json({ error: "too_many_files" }, { status: 400 });
  }

  const { db } = serverContext();
  const scope = resolveCreationScope(db, userId, scopeSelection);
  if (!scope.ok) {
    return NextResponse.json(
      { error: scope.code },
      { status: scope.code === "not_found" ? 404 : 500 },
    );
  }

  const versions: UploadResult[] = [];
  for (const file of files) {
    if (!validFilename(file.name)) {
      versions.push({ error: "invalid_filename", name: file.name });
      continue;
    }
    const mediaKind = MIME_KIND[file.type as keyof typeof MIME_KIND];
    if (!mediaKind) {
      versions.push({ error: "unsupported_mime", name: file.name });
      continue;
    }
    const maxBytes = mediaKind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_AUDIO_BYTES;
    if (file.size > maxBytes) {
      versions.push({ error: "file_too_large", name: file.name });
      continue;
    }

    // 声明的 MIME 可能是伪造的：再按文件头字节核对一次真实类型。
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!matchesDeclaredMediaType(bytes, file.type)) {
      versions.push({ error: "spoofed_mime", name: file.name });
      continue;
    }

    let stagedRef: string | null = null;
    let materialized = false;
    try {
      stagedRef = storeBytes(db, bytes, storageCategory(mediaKind), file.type);
      const version = materializeMediaVersion(db, {
        ownerUserId: userId,
        dataRef: stagedRef,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength,
        mediaKind,
        mediaType: file.type,
        displayName: file.name,
      });
      materialized = true;
      if (version.reused) {
        // 复用旧版本：刚落的这份字节没有被任何行引用，删掉。
        discardStoredFile(stagedRef);
        stagedRef = null;
      }
      const membership = ensureScopeMembership(db, {
        scopeId: scope.value.id,
        mediaVersionId: version.id,
        sourceKind: "upload",
        sourceId: version.id,
      });
      if (!membership.ok) throw new Error(membership.kind);
      versions.push({
        id: version.id,
        name: file.name,
        size: file.size,
        type: file.type,
        mediaKind,
        reused: version.reused,
      });
    } catch {
      // 已 materialize 的版本拥有这份字节，这里不能删：万一只是随后的成员关系写入失败，
      // 删字节会留下一个指向缺失对象、又改不动的不可变版本行。只有「落了盘但还没物化」的字节才回收。
      if (stagedRef && !materialized) discardStoredFile(stagedRef);
      versions.push({ error: "storage_error", name: file.name });
    }
  }

  return NextResponse.json({ versions });
}
