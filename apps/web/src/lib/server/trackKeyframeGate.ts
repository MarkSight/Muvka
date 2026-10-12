/**
 * 首帧版式 / 复制证据的现场评估（D-314）：派发视频之前对所选首帧跑 `evaluateKeyframeGate`。
 *
 * 数据通道：所选首帧文件 + 本镜头身份参考图 → ffmpeg 缩成灰度像素 → 纯函数检测 → 证据。
 * 边界：只读文件、不写库。这类检测在真实首帧上有约 9% 命中率需人工判（D-314），所以结论只用来
 * 「要求人工确认」，不是硬拒绝：解码不了（远端地址、ffmpeg 缺失、文件损坏）一律当作无法评估，不拦截。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { runFfmpeg } from "./ffmpeg";
import {
  type GrayImage,
  type KeyframeCopyReference,
  type KeyframeGateEvidence,
  evaluateKeyframeGate,
} from "./keyframeCopyDetection";

/** 灰度解码的最长边；与检测的 `workSize` 同量级，再大只是白算。 */
const DECODE_LONG_EDGE = 256;

/** 解码替身签名：入参是宿主本地绝对路径；无法解码返回 null。 */
export type DecodeGrayImage = (absolutePath: string) => Promise<GrayImage | null>;

/** 用 ffprobe 量尺寸、ffmpeg 缩成 8 位灰度原始像素；任何一步失败都返回 null，不抛错。 */
export const decodeGrayImage: DecodeGrayImage = async (absolutePath) => {
  if (/^(https?:|data:|blob:)/i.test(absolutePath)) return null;
  const directory = mkdtempSync(join(tmpdir(), "keyframe-gray-"));
  try {
    const probe = await probeDeliveryMedia({ mediaPath: absolutePath });
    const size = probe.status === "available" ? probe.facts.video.resolution : null;
    if (!size || size.width <= 0 || size.height <= 0) return null;
    const scale = Math.min(1, DECODE_LONG_EDGE / Math.max(size.width, size.height));
    const width = Math.max(1, Math.round(size.width * scale));
    const height = Math.max(1, Math.round(size.height * scale));
    const output = join(directory, "gray.raw");
    await runFfmpeg(
      [
        "-y",
        "-i",
        absolutePath,
        "-frames:v",
        "1",
        "-vf",
        `scale=${width}:${height},format=gray`,
        "-f",
        "rawvideo",
        output,
      ],
      {},
    );
    const data = readFileSync(output);
    return data.byteLength === width * height ? { width, height, data } : null;
  } catch {
    return null;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

/**
 * 评估一张首帧；首帧本身解码不了返回 null（无法评估）。解码不了的参考板直接跳过，
 * 没有参考板时复制检测自己给 inconclusive，版式检查不受影响。
 */
export async function assessKeyframe(input: {
  framePath: string;
  referencePaths: readonly string[];
  decode?: DecodeGrayImage;
}): Promise<KeyframeGateEvidence | null> {
  const decode = input.decode ?? decodeGrayImage;
  const frame = await decode(input.framePath);
  if (!frame) return null;
  const references: KeyframeCopyReference[] = [];
  for (const [index, path] of input.referencePaths.entries()) {
    const image = await decode(path);
    if (image) references.push({ id: `ref_${index}`, image });
  }
  return evaluateKeyframeGate(frame, references);
}

/** 首帧存疑且没有人工批准：派发前拦下，消息以诊断码开头并带证据摘要。 */
export class KeyframeConfirmationRequiredError extends Error {
  readonly code = "keyframe_confirmation_required";

  constructor(
    readonly storyboardId: string,
    evidence: KeyframeGateEvidence,
  ) {
    super(
      `keyframe_confirmation_required: ${evidence.suspicions.join("+")} ${JSON.stringify({
        storyboardId,
        splitPanels: evidence.layout.metrics?.splitPanels ?? null,
        textBand: evidence.layout.metrics?.textBand ?? null,
        copy: { verdict: evidence.copy.verdict, referenceId: evidence.copy.referenceId ?? null },
      })}`,
    );
    this.name = "KeyframeConfirmationRequiredError";
  }
}
