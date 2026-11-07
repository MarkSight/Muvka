/**
 * 语音输入的同步识别路由（D-815）：录音 → 文本，不落库、不建任务。
 *
 * 为什么不进任务中心：口述是交互式的，任务中心按秒轮询再加客户端轮询体感太慢；录音与识别文本在请求结束
 * 即删除，库里不留任何语音内容。代价是不经任务中心的连接池并发闸门（设计 §5 R-5 已接受）。
 *
 * 鉴权与隔离：当前用户，未登录 401；给了 `projectId` 就要求该项目属于当前用户，否则 404（与不存在不区分）。
 * 校验顺序：读表单（体上限）→ 项目 → 识别 provider（不可用 409，此前不写任何文件）→ 文件头嗅探（415）
 * → 写入 `storage/intermediate/speech/<id>/` → 探测（无音频 422、过短 422、过长 413）→ 单块规整 → 识别。
 * 超时：识别单请求 60 s（504 `transcription_timeout`）；客户端断开即中止上游请求，不写响应（499）。
 * 清理：`finally` 删整个临时目录（成功、失败、中止都删）；残留由启动清扫兜底。
 * 不计费、不记用量；日志只记码与时长，不记识别文本；错误体只含稳定码。
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readAudioUploadForm, sniffAudioFormat } from "@/lib/server/audioUpload";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { probeDeliveryMedia } from "@/lib/server/deliveryMediaProbe";
import { requireProject } from "@/lib/server/guard";
import { normalizeAudioChunk, transcribeChunk } from "@/lib/server/speechTranscription";
import { resolveJobProviderForOwner } from "@/lib/server/workers";
import { dataPath } from "@muvka/db";
import { TranscriptionError } from "@muvka/providers";
import { newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import {
  DICTATION_ALLOWED_FORMATS,
  DICTATION_DURATION_SLACK_MS,
  DICTATION_MAX_MS,
  DICTATION_MIN_MS,
  DICTATION_REQUEST_TIMEOUT_MS,
  DICTATION_UPLOAD_MAX_BYTES,
  type DictationErrorCode,
  type DictationResponse,
} from "./contract";

const CJK = /[぀-ヿ㐀-鿿＀-￯]/;

function fail(code: DictationErrorCode, status: number) {
  return NextResponse.json({ error: code }, { status });
}

/** 逐行文本拼成一段：相邻字符有 CJK 时不加空格，其余加一个空格。 */
function joinLines(lines: Array<{ text: string }>): string {
  let result = "";
  for (const { text } of lines) {
    const piece = text.trim();
    if (!piece) continue;
    if (!result) result = piece;
    else result += CJK.test(result.slice(-1)) || CJK.test(piece.slice(0, 1)) ? piece : ` ${piece}`;
  }
  return result;
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return fail("unauthorized", 401);

  const upload = await readAudioUploadForm(req, DICTATION_UPLOAD_MAX_BYTES);
  if (!upload.ok) return upload.response;
  const audio = upload.form.get("audio");
  if (!(audio instanceof Blob) || audio.size === 0) return fail("invalid_input", 400);
  if (audio.size > DICTATION_UPLOAD_MAX_BYTES) return fail("payload_too_large", 413);

  const projectId = upload.form.get("projectId");
  if (typeof projectId === "string" && projectId) {
    if (!(await requireProject(projectId))) return fail("not_found", 404);
  }
  const languageHint = upload.form.get("language");

  const { db } = serverContext();
  let resolved: ReturnType<typeof resolveJobProviderForOwner>;
  try {
    resolved = resolveJobProviderForOwner(db, userId, "transcription");
  } catch {
    return fail("transcription_provider_missing", 409);
  }

  const bytes = new Uint8Array(await audio.arrayBuffer());
  const sniffed = sniffAudioFormat(bytes, DICTATION_ALLOWED_FORMATS);
  if (!sniffed) return fail("dictation_unsupported_format", 415);

  const dir = join(dataPath("storage", "intermediate", "speech"), newId("dic"));
  // 超时用显式定时器：与取消信号合并，超时与客户端断开可以区分。
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), DICTATION_REQUEST_TIMEOUT_MS);
  const signal = AbortSignal.any([req.signal, timeout.signal]);
  try {
    await mkdir(dir, { recursive: true });
    const inputPath = join(dir, `input.${sniffed.format}`);
    await writeFile(inputPath, bytes, { flag: "wx" });

    const probe = await probeDeliveryMedia({ mediaPath: inputPath, signal });
    if (probe.status !== "available") return fail("dictation_unsupported_format", 415);
    if (!probe.facts.audio.present) return fail("dictation_no_audio", 422);
    const durationMs = Math.round((probe.facts.durationSec ?? 0) * 1000);
    if (durationMs > DICTATION_MAX_MS + DICTATION_DURATION_SLACK_MS) {
      return fail("dictation_too_long", 413);
    }
    if (durationMs < DICTATION_MIN_MS) return fail("dictation_too_short", 422);

    const chunk = { index: 0, startMs: 0, endMs: durationMs };
    const wavPath = join(dir, "chunk.wav");
    await normalizeAudioChunk({ sourcePath: inputPath, chunk, outputPath: wavPath, signal });

    // 只有模型声明了该语言才发送；没声明（或不在声明里）就忽略，不报错。
    // 模型可以完全不声明 languages（如内置 generic-transcription 的默认模型），
    // 这里必须回退空数组，否则带语言提示的请求会抛 TypeError 变成裸 500（2026-11-06 桌面冒烟实证）。
    const declared = resolved.def.models.find(
      (model) => model.kind === "transcription" && model.modelName === resolved.modelName,
    );
    const languages = declared?.kind === "transcription" ? (declared.languages ?? []) : [];
    const language =
      typeof languageHint === "string" && languages.includes(languageHint)
        ? languageHint
        : undefined;

    const result = await transcribeChunk({
      resolved,
      wavPath,
      chunk,
      ...(language ? { language } : {}),
      signal,
    });
    const body: DictationResponse = { text: joinLines(result.lines), language: language ?? null };
    return NextResponse.json(body);
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 499 });
    if (timeout.signal.aborted) return fail("transcription_timeout", 504);
    if (error instanceof TranscriptionError) {
      return fail(
        error.code === "transcription_rejected" ||
          error.code === "transcription_unreachable" ||
          error.code === "transcription_response_invalid"
          ? error.code
          : "transcription_rejected",
        502,
      );
    }
    // 未分类异常目前只会变成裸 500；不落栈就无法定位生产环境里的管线失败（2026-11-06 桌面冒烟实证）。
    console.error("[dictations] unclassified failure:", error);
    return fail("dictation_failed", 500);
  } finally {
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  }
}
