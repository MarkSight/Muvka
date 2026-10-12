/**
 * 音色克隆样本上传：接收真人声音样本，落盘后排队 `voice_clone_prepare` 任务做预处理、质检与试听合成。
 *
 * 数据通道：上传对话框（multipart）→ 本路由 → `storage.storeBytes` 落样本 → `TaskCenter.createOrReuseActive` →
 * `runVoiceClonePrepare`；草稿 profile、锚点候选、试听都由 worker 产出，本层不写行。
 * 授权（U-V3）：只允许上传本人或已获书面授权的真人声音，授权声明与逐字转写都必填——仓库没有 ASR，
 * 转写只能由用户给出。`consentKind` 取 `own_voice` / `authorized_speaker`，后者必须给 `speakerName`；
 * 声明人固定为当前登录用户，不收客户端传来的身份。不做影视 / 他人作品的技术识别（做不到），靠对话框说明。
 * 校验：体上限 20 MiB（`VOICE_SAMPLE_MAX_BYTES`）；格式按字节头核验 wav / mp3 / m4a，不信任扩展名与声明的 MIME；
 * 时长 5～30 s 由 worker 实测（不自动截断，会破坏转写对齐）。
 * 隐私：样本只落 Data Root，不进日志与错误信息。
 * 成功：标准任务提交结构。错误：404 `not_found`；400 `invalid_input` / `file_required` /
 * `voice_consent_required` / `voice_transcript_required`；413 `payload_too_large`；415 `invalid_media_type`。
 * 被 `taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import {
  VOICE_SAMPLE_MAX_BYTES,
  readAudioUploadForm,
  sniffAudioFormat,
} from "@/lib/server/audioUpload";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { discardStoredFile, storeBytes } from "@/lib/server/storage";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** 授权声明与显示名等短文本字段的长度上限（字符）。 */
const SHORT_TEXT_MAX_CHARS = 200;
/** 逐字转写长度上限（字符）：锚点最长 30 s，约 300 字；留出余量。 */
const TRANSCRIPT_MAX_CHARS = 2000;

function text(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const read = await readAudioUploadForm(req, VOICE_SAMPLE_MAX_BYTES);
  if (!read.ok) return read.response;
  const { form } = read;

  const { db, taskCenter } = serverContext();
  const asset = db
    .select({ id: assets.id, name: assets.name, type: assets.type })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, text(form, "assetId"))))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (asset.type !== "character")
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const model = text(form, "model");
  if (!model) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const file = form.get("file");
  if (!(file instanceof File))
    return NextResponse.json({ error: "file_required" }, { status: 400 });

  const consentKind = text(form, "consentKind");
  const speakerName = text(form, "speakerName").slice(0, SHORT_TEXT_MAX_CHARS);
  const note = text(form, "note").slice(0, SHORT_TEXT_MAX_CHARS);
  if (
    (consentKind !== "own_voice" && consentKind !== "authorized_speaker") ||
    (consentKind === "authorized_speaker" && !speakerName)
  )
    return NextResponse.json({ error: "voice_consent_required" }, { status: 400 });
  const transcript = text(form, "transcript");
  if (!transcript)
    return NextResponse.json({ error: "voice_transcript_required" }, { status: 400 });
  if (transcript.length > TRANSCRIPT_MAX_CHARS)
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  if (file.size > VOICE_SAMPLE_MAX_BYTES)
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sniffed = sniffAudioFormat(bytes, ["wav", "mp3", "m4a"]);
  if (!sniffed) return NextResponse.json({ error: "invalid_media_type" }, { status: 415 });

  const name = text(form, "name").slice(0, SHORT_TEXT_MAX_CHARS);
  const language = text(form, "language").slice(0, SHORT_TEXT_MAX_CHARS);
  const sampleDataRef = storeBytes(db, bytes, "audio", sniffed.mime);
  const submission = emptyTaskSubmission();
  try {
    assertTaskEntrypoint("voice_clone_prepare", "page_route");
    addTaskSubmission(
      submission,
      taskCenter.createOrReuseActive({
        projectId,
        type: "voice_clone_prepare",
        relatedObject: { kind: "asset", id: asset.id },
        model,
        description: `Check a voice sample: ${asset.name}`,
        payload: {
          sampleDataRef,
          transcript,
          consent: {
            kind: consentKind,
            ...(speakerName ? { speakerName } : {}),
            ...(note ? { note } : {}),
          },
          declaredByUserId: project.userId,
          ...(name ? { name } : {}),
          ...(language ? { language } : {}),
        },
      }),
    );
  } catch (error) {
    discardStoredFile(sampleDataRef);
    throw error;
  }
  return NextResponse.json(submission);
}
