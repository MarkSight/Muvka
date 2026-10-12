/**
 * 音效素材上传：校验授权声明与格式，规范化后用 ffmpeg 测量并判定，合格才入库。
 *
 * 数据通道：素材库上传对话框（multipart）→ 本路由 → 临时文件 → `soundNormalize`（按层规范化到 48 kHz / 16-bit
 * wav 与参考电平）→ `measureSoundFile` 实测 → `judgeSoundAsset` 判定 → 落 `library` 分类 → `materializeMediaVersion`
 * → `registerSoundEntry`。判定对象是规范化之后的文件，所以阈值与入库字节一致。
 * 授权（D-413）：声明必须勾选；授权类型只收 own / cc0 / cc_by / commercial_license，NC / ND / 未知一律
 * `sound_license_invalid`；cc_by 必须署名（`sound_attribution_required`）。声明人固定为当前登录用户。
 * 格式：体上限 30 MiB；按字节头核验 wav / mp3 / m4a / ogg，不信任扩展名与声明的 MIME。
 * 作用域（U-S1）：条目属于本项目，别的项目看不到。
 * 不合格：422 `sound_qa_failed`，`codes` 列出全部原因（`soundAssetQa` 的稳定码），什么都不入库、临时文件全部删除；
 * ffmpeg / ffprobe 不可用：503 `sound_qa_unavailable`（不能把没测过的素材放进可选池）。
 * 成功：201 `{entry, mediaPath}`；新条目默认 `listening_review = unreviewed`，技术合格不等于听感合格。
 * 错误：404 `not_found`；400 `sound_declaration_required` / `sound_license_invalid` /
 * `sound_attribution_required` / `invalid_category` / `invalid_input` / `file_required`；413 `payload_too_large`；
 * 415 `invalid_media_type`。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  SOUND_UPLOAD_MAX_BYTES,
  readAudioUploadForm,
  sniffAudioFormat,
} from "@/lib/server/audioUpload";
import { serverContext } from "@/lib/server/context";
import { materializeMediaVersion } from "@/lib/server/dataObjects/mediaVersionCommands";
import { registerSoundEntry } from "@/lib/server/dataObjects/soundLibraryCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { runFfmpeg } from "@/lib/server/ffmpeg";
import { requireProject } from "@/lib/server/guard";
import { judgeSoundAsset } from "@/lib/server/soundLibrary/soundAssetQa";
import { measureSoundFile } from "@/lib/server/soundLibrary/soundMeasure";
import {
  buildNormalizeFfmpegArgs,
  computeNormalizeGainDb,
} from "@/lib/server/soundLibrary/soundNormalize";
import { discardStoredFile, storageRoot, storeBytes } from "@/lib/server/storage";
import { materializeForProvider, toDataRef } from "@markartland/db";
import {
  MUSIC_BUCKET_IDS,
  SOUND_LICENSE_KINDS,
  SoundLibraryLayer,
  getSoundCategory,
  newId,
  now,
} from "@markartland/shared";
import { NextResponse } from "next/server";

/** 标题等短文本字段的长度上限（字符）。 */
const SHORT_TEXT_MAX_CHARS = 200;

function text(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

/** 层与类别必须对得上：环境床 / 音效按分类表，配乐按情绪桶。 */
function categoryFitsLayer(layer: SoundLibraryLayer, category: string): boolean {
  if (layer === "music") return (MUSIC_BUCKET_IDS as readonly string[]).includes(category);
  return getSoundCategory(category)?.layer === layer;
}

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const read = await readAudioUploadForm(req, SOUND_UPLOAD_MAX_BYTES);
  if (!read.ok) return read.response;
  const { form } = read;

  if (text(form, "declared") !== "true")
    return NextResponse.json({ error: "sound_declaration_required" }, { status: 400 });
  const licenseKind = text(form, "licenseKind");
  if (!(SOUND_LICENSE_KINDS as readonly string[]).includes(licenseKind))
    return NextResponse.json({ error: "sound_license_invalid" }, { status: 400 });
  const attribution = text(form, "attribution").slice(0, SHORT_TEXT_MAX_CHARS);
  if (licenseKind === "cc_by" && !attribution)
    return NextResponse.json({ error: "sound_attribution_required" }, { status: 400 });
  const sourceNote = text(form, "sourceNote").slice(0, SHORT_TEXT_MAX_CHARS * 2);

  const layerParsed = SoundLibraryLayer.safeParse(text(form, "layer"));
  const category = text(form, "category");
  if (!layerParsed.success || !categoryFitsLayer(layerParsed.data, category))
    return NextResponse.json({ error: "invalid_category" }, { status: 400 });
  const layer = layerParsed.data;
  const title = text(form, "title").slice(0, SHORT_TEXT_MAX_CHARS);
  if (!title) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  // 环境床必须能循环；配乐默认按可循环处理，音效是一次性的。
  const loopable = layer === "sfx" ? false : text(form, "loopable") !== "false";

  const file = form.get("file");
  if (!(file instanceof File))
    return NextResponse.json({ error: "file_required" }, { status: 400 });
  if (file.size > SOUND_UPLOAD_MAX_BYTES)
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sniffed = sniffAudioFormat(bytes, ["wav", "mp3", "m4a", "ogg"]);
  if (!sniffed) return NextResponse.json({ error: "invalid_media_type" }, { status: 415 });

  const { db } = serverContext();
  const rawRef = storeBytes(db, bytes, "intermediate", sniffed.mime);
  const directory = join(storageRoot(db), "library");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const outputPath = join(directory, `${newId("obj")}.wav`);
  const outputRef = toDataRef(outputPath);
  try {
    let measurement: Awaited<ReturnType<typeof measureSoundFile>>;
    try {
      const rawPath = materializeForProvider(rawRef);
      const raw = await measureSoundFile(rawPath);
      const args = buildNormalizeFfmpegArgs(
        rawPath,
        outputPath,
        computeNormalizeGainDb(layer, raw),
      );
      // 音效统一单声道（入库校验要求），立体声素材在规范化时下混。
      await runFfmpeg(layer === "sfx" ? [...args.slice(0, -1), "-ac", "1", outputPath] : args);
      measurement = await measureSoundFile(outputPath, { loop: layer !== "sfx" && loopable });
    } catch {
      discardStoredFile(outputRef);
      return NextResponse.json({ error: "sound_qa_unavailable" }, { status: 503 });
    }
    const verdict = judgeSoundAsset({ layer, loopable, measurement });
    if (verdict.state === "failed") {
      discardStoredFile(outputRef);
      return NextResponse.json({ error: "sound_qa_failed", codes: verdict.codes }, { status: 422 });
    }

    const outputBytes = readFileSync(outputPath);
    const version = materializeMediaVersion(db, {
      ownerUserId: project.userId,
      dataRef: outputRef,
      sha256: createHash("sha256").update(outputBytes).digest("hex"),
      byteLength: statSync(outputPath).size,
      mediaKind: "audio",
      mediaType: "audio/wav",
      displayName: file.name,
      durationMs: Math.round(measurement.durationMs),
      audioSampleRateHz: measurement.sampleRateHz,
      audioChannels: measurement.channels,
    });
    // 命中去重时库里已有同字节版本，刚写的文件是多余的。
    if (version.dataRef !== outputRef) discardStoredFile(outputRef);

    const registered = registerSoundEntry(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      {
        mediaVersionId: version.id,
        layer,
        category,
        source: licenseKind === "own" ? "user_recorded" : "licensed_upload",
        license: {
          kind: licenseKind,
          ...(attribution ? { attribution } : {}),
          ...(sourceNote ? { sourceNote } : {}),
          declaredByUserId: project.userId,
          declaredAt: now(),
        },
        title,
        durationMs: Math.round(measurement.durationMs),
        loopable,
        loopStartMs: loopable ? 0 : null,
        loopEndMs: loopable ? Math.round(measurement.durationMs) : null,
        integratedLufs: measurement.integratedLufs,
        truePeakDb: measurement.truePeakDb,
        sampleRateHz: measurement.sampleRateHz,
        channels: measurement.channels,
        qaState: "passed",
        qaReport: { codes: verdict.codes, measurement },
      },
    );
    if (!registered.ok) return domainFailureResponse(registered);
    return NextResponse.json(
      { entry: registered.value, mediaPath: version.dataRef },
      { status: 201 },
    );
  } finally {
    discardStoredFile(rawRef);
  }
}
