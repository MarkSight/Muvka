/**
 * 音频上传路由的共用防线：体大小上限、按字节头核验容器格式。
 *
 * 服务对象：音色克隆样本上传与音效素材上传。浏览器声明的 MIME 与扩展名都是客户端可控的，所以这里只信文件头：
 * 判不出来就拒收，不退回信任声明类型。边界：不解码音频，格式判定只证明「这是个音频容器」，
 * 时长 / 响度 / 采样率等真实质量由 ffmpeg 测量把关。
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readFormDataBody,
} from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";

/**
 * 音色克隆样本上限，单位字节（20 MiB）。设计稿 D-409：锚点 5～30 s，原始样本哪怕是无损 wav
 * 也远小于它——这里只收时长受限的人声样本，不需要音频参考级的更大上限。
 */
export const VOICE_SAMPLE_MAX_BYTES = 20 * 1024 * 1024;
/**
 * 音效素材上传上限，单位字节（30 MiB）：配乐最长 180 s 的 48 kHz 16-bit 立体声 wav 约 33 MiB，
 * 受 `API_MUTATION_MAX_BYTES`（32 MiB）整体请求上限约束，所以取其下方留出表单开销的值；更长的素材要先压缩成 mp3 / m4a。
 */
export const SOUND_UPLOAD_MAX_BYTES = 30 * 1024 * 1024;
/** multipart 表单字段与边界的开销余量，单位字节（1 MiB）：体上限 = 文件上限 + 余量，文件本身再单独核对。 */
const FORM_OVERHEAD_BYTES = 1024 * 1024;

export type UploadAudioFormat = "wav" | "mp3" | "m4a" | "ogg" | "webm";

const MIME_BY_FORMAT: Record<UploadAudioFormat, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  webm: "audio/webm",
};

function ascii(bytes: Uint8Array, start: number, text: string): boolean {
  if (bytes.length < start + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[start + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** 按文件头判容器格式；不在 `allowed` 内或判不出返回 null。 */
export function sniffAudioFormat(
  bytes: Uint8Array,
  allowed: readonly UploadAudioFormat[],
): { format: UploadAudioFormat; mime: string } | null {
  let format: UploadAudioFormat | null = null;
  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WAVE")) format = "wav";
  else if (ascii(bytes, 0, "ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0))
    format = "mp3";
  else if (ascii(bytes, 4, "ftyp")) format = "m4a";
  else if (ascii(bytes, 0, "OggS")) format = "ogg";
  // Matroska / WebM 的 EBML 头；浏览器录音（MediaRecorder）默认产出它。
  else if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    format = "webm";
  if (!format || !allowed.includes(format)) return null;
  return { format, mime: MIME_BY_FORMAT[format] };
}

/**
 * 读 multipart 表单，体上限 = `maxFileBytes` + 表单开销。
 *
 * 失败返回可直接回给客户端的响应：超限 413 `payload_too_large`，其余解析问题 400 `invalid_multipart`。
 */
export async function readAudioUploadForm(
  req: Request,
  maxFileBytes: number,
): Promise<{ ok: true; form: FormData } | { ok: false; response: NextResponse }> {
  try {
    const form = await readFormDataBody(
      req,
      Math.min(API_MUTATION_MAX_BYTES, maxFileBytes + FORM_OVERHEAD_BYTES),
    );
    return { ok: true, form };
  } catch (error) {
    if (error instanceof RequestBodyError && error.code === "payload_too_large") {
      return {
        ok: false,
        response: NextResponse.json({ error: error.code }, { status: error.status }),
      };
    }
    return {
      ok: false,
      response: NextResponse.json({ error: "invalid_multipart" }, { status: 400 }),
    };
  }
}

/** 口述临时目录的残留判定年龄，单位 ms（1 小时）：正常请求在 3 分钟内结束并自删，更老的只能是进程中途退出留下的。 */
export const DICTATION_STALE_DIR_MS = 60 * 60 * 1000;

/**
 * 启动时清扫 `storage/intermediate/speech/` 下修改时间早于 {@link DICTATION_STALE_DIR_MS} 的残留口述目录。
 * 只删这个目录内的子目录，不碰其他分类、不碰散落文件；目录不存在是空操作。返回删除的目录数。
 */
export function sweepStaleDictationDirs(speechRoot: string, now: number): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(speechRoot);
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(speechRoot, name);
    try {
      const info = statSync(path);
      if (!info.isDirectory() || now - info.mtimeMs <= DICTATION_STALE_DIR_MS) continue;
      rmSync(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 清扫是尽力而为：单个目录失败不影响启动，也不影响其余目录。
    }
  }
  return removed;
}
