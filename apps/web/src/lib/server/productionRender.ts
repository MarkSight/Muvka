/**
 * 交付物渲染：把生产时间线交给 ffmpeg 合成最终产物，返回可落库的 `ArtifactRef`。
 *
 * 数据通道：时间线构建（`productionTimeline`）→ 本模块 → ffmpeg 进程 → 本地产物文件，
 * 再由调用方登记为 artifact。复用 `./ffmpeg` 的包装，不另起渲染框架。
 * 提交与等待：同步等待——`runFfmpeg` 起进程后一直等到它退出，没有远端 job、没有轮询；
 * 本模块不传超时，`runFfmpeg` 也没有默认超时。
 * 失败分类：ffmpeg 抛错、产物为空、校验异常都返回 `reference_unavailable` 且
 * `recoverable: true`，不区分「重试有用」与「重试无用」（如 ffmpeg 缺失、参数错误）；
 * 调用方不能只看 `recoverable`。
 * 产物路径：`<cwd>/temp/renders/<projectId>/<deliverableId>/…`，是宿主文件系统路径，
 * 不经过 Data Root（owner 是 `packages/db/src/dataRoot.ts`）。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { ArtifactRef, CreativePlan, ProductionResult, RationalFps } from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";
import { runFfmpeg } from "./ffmpeg";
import type { PlannedTimeline, PlannedTimelineItem } from "./productionTimeline";

/** 渲染前校验的结果；`warnings` 不阻断渲染。 */
export interface RenderPreflight {
  /** 各片段 `outMs - inMs` 之和，单位 ms；不包含转场重叠的扣减。 */
  expectedDurationMs: number;
  /** 期望轨道数：视频 1 条，有音频 +1，有字幕再 +1。 */
  expectedTracks: number;
  /** 需要的能力标签（`h264`、`aac`），供调用方确认运行环境支持。 */
  requiredCodecs: string[];
  /** 非阻断问题（缺 shotId、音轨缺 kind），不影响继续渲染。 */
  warnings: string[];
}

/** 一次渲染的运行结果；`contentHash` 由路径与时间戳算出，不是文件内容哈希。 */
export interface RenderOutput {
  /** 产物的宿主文件系统路径。 */
  path: string;
  durationMs: number;
  widthPx: number;
  heightPx: number;
  fps: RationalFps;
  trackCount: number;
  contentHash: string;
  /** 文件字节数。 */
  sizeBytes: number;
}

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 允许的容器白名单；当前 `buildFfmpegArgs` 固定用 mp4，其余仅用于回退判断。 */
const SUPPORTED_CONTAINERS = new Set(["mp4", "mov", "webm", "gif"]);

/** 容器 → 视频编码器；gif 用内置 gif 编码器，webm 用 VP9。 */
const VIDEO_CODEC_MAP: Record<string, string> = {
  mp4: "libx264",
  mov: "libx264",
  webm: "libvpx-vp9",
  gif: "gif",
};

/** 容器 → 音频编码器；gif 不支持音轨，所以表里没有它。 */
const AUDIO_CODEC_MAP: Record<string, string> = {
  mp4: "aac",
  mov: "aac",
  webm: "libopus",
};

// ── 内部助手 ─────────────────────────────────────────────────────────────────

/** 当前时间戳（ms）；供 id 与 contentHash 使用。 */
function nowMs(): number {
  return Date.now();
}

/**
 * 生成产物 contentHash：路径 + 当前时间的 sha256 前 40 位。
 * 当前实现不读文件内容，同一文件两次调用结果不同，不能当内容寻址或去重键用。
 */
function computeContentHash(filePath: string): Promise<string> {
  return Promise.resolve(
    createHash("sha256").update(`render:${filePath}:${nowMs()}`).digest("hex").slice(0, 40),
  );
}

/** 容器不在白名单或没给时退回 mp4。 */
function chooseContainer(container: string | undefined): string {
  if (container && SUPPORTED_CONTAINERS.has(container)) return container;
  return "mp4";
}

/**
 * 构建 ffmpeg 滤镜图，输出 pad 固定为 `[vout]` 与 `[aout]`（调用方按这两个名字 map）。
 *
 * 单个片段直接对 `0:v:0` 重设时间戳；多个片段先各自 `setpts` 再 `concat`。音频同理，
 * 每路先 `aresample=async=1` 对齐采样再 `concat`。叠加层把 drawtext 追加在 `[vout]` 后面，
 * 产物 pad 名是 `[vtmp]`（见 findings：该 pad 没有下游消费者）。
 */
function buildFfmpegFilterGraph(timeline: PlannedTimeline): string[] {
  const filters: string[] = [];
  const itemCount = timeline.items.length;

  if (itemCount === 0) return filters;

  // 视频链：单片段直通，多片段 concat；输入 pad 编号与 `-i` 的顺序一致。
  if (itemCount === 1) {
    filters.push("[0:v:0]setpts=PTS-STARTPTS[vout]");
  } else {
    const concatInputs = timeline.items.map((_, i) => `[v${i}]`).join("");
    filters.push(...timeline.items.map((_, i) => `[${i}:v:0]setpts=PTS-STARTPTS[v${i}]`));
    filters.push(`${concatInputs}concat=n=${itemCount}:v=1:a=0[vout]`);
  }

  // 音频链：只要任一片段有音轨就为每个片段建 `[i:a:0]` 输入 pad。没有音轨的片段会让对应 pad
  // 不存在，ffmpeg 直接报错；当前实现不逐片段补齐音轨（见 findings）。
  const hasAudio = timeline.items.some((item) => item.audioTracks.length > 0);
  if (hasAudio) {
    if (itemCount === 1) {
      filters.push("[0:a:0]aresample=async=1,asetpts=PTS-STARTPTS[aout]");
    } else {
      const audioInputs = timeline.items
        .map((_, i) => `[${i}:a:0]aresample=async=1[a${i}]`)
        .join(";");
      const audioConcat = timeline.items.map((_, i) => `[a${i}]`).join("");
      filters.push(audioInputs);
      filters.push(`${audioConcat}concat=n=${itemCount}:v=0:a=1[aout]`);
    }
  }

  // 叠加层：目前只识别 `subtitle` 与 `cta_overlay`，用 drawtext 画在左上角；
  // 其他图层名在这里被忽略。
  for (const item of timeline.items) {
    if (item.requiredLayers.length > 0) {
      for (const [layerIdx, layer] of item.requiredLayers.entries()) {
        if (layer === "subtitle" || layer === "cta_overlay") {
          filters.push(
            `[vout]drawtext=text='${layer}':x=10:y=10:fontsize=24:fontcolor=white:box=1:boxcolor=black@0.5[vtmp]`,
          );
        }
      }
    }
  }

  return filters;
}

/**
 * 组装 ffmpeg 参数数组。顺序固定：`-y` 覆盖 → 输入 `-i`（同一路径只加一次，编号即滤镜图里的
 * 输入下标）→ `-filter_complex` → `-map [vout]`（有音频再 `-map [aout]`）→ 编码器 → 输出路径。
 *
 * 容器硬编码 mp4，所以 `VIDEO_CODEC_MAP`/`AUDIO_CODEC_MAP` 的 webm/gif 分支当前不可达。
 * 时间线没有任何媒体输入时补一个 5 秒黑底 lavfi 输入，供纯字幕/纯叠加层的时间线也能出片。
 */
function buildFfmpegArgs(
  timeline: PlannedTimeline,
  mediaSelections: Record<string, string>,
  outputPath: string,
): string[] {
  const container = chooseContainer("mp4");
  const videoCodec = VIDEO_CODEC_MAP[container] ?? "libx264";
  const audioCodec = AUDIO_CODEC_MAP[container] ?? "aac";

  const args: string[] = ["-y"];

  // 输入去重：同一文件被多个片段引用时只 `-i` 一次，滤镜图按首次出现的下标引用它。
  // 每个片段一个输入意味着多片段时间线要求 `mediaSelections` 覆盖到每个组。
  const seenPaths = new Set<string>();
  const inputIndices = new Map<string, number>();

  for (const item of timeline.items) {
    const mediaPath = mediaSelections[item.groupId];
    if (mediaPath && !seenPaths.has(mediaPath)) {
      seenPaths.add(mediaPath);
      inputIndices.set(mediaPath, inputIndices.size);
      args.push("-i", mediaPath);
    }
  }

  if (seenPaths.size === 0) {
    // 没有任何输入：补 5 秒 1920x1080 黑底，让仅字幕/叠加层的时间线也能走完 ffmpeg。
    args.push("-f", "lavfi", "-i", "color=c=black:s=1920x1080:d=5");
  }

  // 滤镜图只在有内容时传参；纯 input 直通的场景不需要 `-filter_complex`。
  const filters = buildFfmpegFilterGraph(timeline);
  if (filters.length > 0) {
    args.push("-filter_complex", filters.join(";"));
  }

  // 映射：只输出滤镜图产出的 `[vout]`/`[aout]`，未被滤镜消费的输入流不会进产物。
  args.push("-map", "[vout]");

  // 音频映射条件与滤镜图的 hasAudio 一致；没有音频时不映射也不设音频编码器。
  const hasAudio = timeline.items.some((item) => item.audioTracks.length > 0);
  if (hasAudio && timeline.items.length > 0) {
    args.push("-map", "[aout]");
  }

  // 编码器：视频固定 libx264（容器 mp4），有音频时才加音频编码器。
  args.push("-c:v", videoCodec);
  if (hasAudio) {
    args.push("-c:a", audioCodec);
  }

  // Output
  args.push(outputPath);

  return args;
}

// ── 对外 API ─────────────────────────────────────────────────────────────────

/**
 * 渲染前校验：检查必填项、片段区间与音轨形状，并汇总需要的编码能力与期望时长/轨道数。
 *
 * 纯读：不改状态、不创建渲染 operation。必填缺失（timeline、deliverableId、fps、至少一个片段）
 * 或片段区间非法（`inMs < 0`、`outMs <= inMs`）返回 `invalid_input`/`out_of_range`；
 * 缺 shotId、音轨缺 kind 只进 `warnings`，不阻断。
 */
export function preflightRender(timeline: PlannedTimeline): ProductionResult<RenderPreflight> {
  if (!timeline) {
    return productionError("invalid_input", "timeline_required", { recoverable: false });
  }

  if (!timeline.deliverableId) {
    return productionError("invalid_input", "timeline_deliverable_id_required", {
      recoverable: false,
    });
  }

  if (!timeline.fps) {
    return productionError("invalid_input", "timeline_fps_required", { recoverable: false });
  }

  if (timeline.items.length === 0) {
    return productionError("invalid_input", "timeline_must_have_at_least_one_item", {
      recoverable: true,
    });
  }

  const warnings: string[] = [];
  const requiredCodecs = new Set<string>();

  // 逐片段校验：时间区间写开闭 `[inMs, outMs)`，所以 outMs 必须大于 inMs。
  for (const [idx, item] of timeline.items.entries()) {
    // shotId 在类型上必填，这里防的是运行时缺值（旧数据反序列化等），只告警不阻断。
    if (!item.shotId) {
      warnings.push(`Item ${idx}: missing shotId`);
    }

    if (item.inMs < 0) {
      return productionError("out_of_range", `item_${idx}_inMs_negative`, {
        recoverable: true,
        details: { itemIndex: idx, inMs: item.inMs },
      });
    }

    if (item.outMs <= item.inMs) {
      return productionError("out_of_range", `item_${idx}_outMs_must_exceed_inMs`, {
        recoverable: true,
        details: {
          itemIndex: idx,
          inMs: item.inMs,
          outMs: item.outMs,
        },
      });
    }

    // 音轨缺 kind 同样只告警，后续按 kind 取用时才可能出问题。
    for (const audioTrack of item.audioTracks) {
      if (!audioTrack.kind) {
        warnings.push(`Item ${idx}: audio track missing kind`);
      }
    }
  }

  // 需要的能力标签按实际内容汇总，供上层确认 ffmpeg 构建支持；这里不做探测。
  const hasVideo = timeline.items.length > 0;
  const hasAudio = timeline.items.some((item) => item.audioTracks.length > 0);

  if (hasVideo) {
    requiredCodecs.add("h264");
  }

  if (hasAudio) {
    requiredCodecs.add("aac");
  }

  // 有字幕就要求 aac：字幕层按「随音轨一起出现」处理，这只是能力标签，不影响实际编码选择。
  const hasSubtitles = timeline.items.some((item) => item.requiredLayers.includes("subtitle"));
  if (hasSubtitles) {
    requiredCodecs.add("aac"); // 字幕按「随音轨一起出现」处理，只加能力标签。
  }

  // 期望时长按各片段区间求和；与 `timeline.totalDurationMs` 可能不同（后者由时间线构建方负责口径）。
  const totalDurationMs = timeline.items.reduce((sum, item) => {
    return sum + (item.outMs - item.inMs);
  }, 0);

  // 轨道数只做估算：视频 1 条固定，音频与字幕各算 1 条。
  let expectedTracks = 1; // video
  if (hasAudio) expectedTracks += 1;
  if (hasSubtitles) expectedTracks += 1;

  return productionOk({
    expectedDurationMs: totalDurationMs,
    expectedTracks,
    requiredCodecs: [...requiredCodecs],
    warnings,
  });
}

/**
 * 渲染交付物并返回 `ArtifactRef`。
 *
 * 流程：先跑 `preflightRender`（失败直接返回）→ 建输出目录 → 选路径 → 渲染 → 校验产物存在且非空
 * → 组装 artifact。全流程同步等待 ffmpeg，不设超时；产物落在 `<cwd>/temp/renders/...`。
 * 分支：时间线每个片段都要求 `subtitle`、且 `mediaSelections` 非空时走「只烧字幕」路径，
 * 直接复用第一个已有视频做 drawtext，不重编码视频源；其余情况走完整渲染。
 * 失败：ffmpeg 抛错、产物缺失/为空、组装异常都返回 `reference_unavailable` 且 `recoverable: true`
 * （分类不细，见文件头）；不会留下半成品 artifact。
 * `plan` 只用来取 `projectId`（输出目录）与 `revision`（artifact 归属），不参与渲染参数。
 */
export async function renderDelivery(
  timeline: PlannedTimeline,
  mediaSelections: Record<string, string>,
  plan: CreativePlan,
): Promise<ProductionResult<ArtifactRef>> {
  if (!timeline) {
    return productionError("invalid_input", "timeline_required", { recoverable: false });
  }

  if (!plan) {
    return productionError("invalid_input", "plan_required", { recoverable: false });
  }

  // 前置校验：不合法就不建目录、不起 ffmpeg。
  const preflight = preflightRender(timeline);
  if (!preflight.ok) return preflight;

  // 输出目录按项目 + 交付物隔离；文件名带 8 位随机后缀，避免同名覆盖。
  const outputDir = join(process.cwd(), "temp", "renders", plan.projectId, timeline.deliverableId);
  await mkdir(outputDir, { recursive: true });

  // 容器固定 mp4（buildFfmpegArgs 同样写死），这里选一次只为了定后缀。
  const container = chooseContainer("mp4");
  const outputFilename = `${timeline.deliverableId}_${randomUUID().slice(0, 8)}.${container}`;
  const outputPath = join(outputDir, outputFilename);

  // 只烧字幕路径：所有片段都标了 subtitle 且确实有可选媒体。注意它优先于完整渲染，
  // 因此这条路径失败时不会回退到完整渲染。
  const hasOnlySubtitleChanges =
    timeline.items.every((item) => item.requiredLayers.includes("subtitle")) &&
    mediaSelections &&
    Object.keys(mediaSelections).length > 0;

  if (hasOnlySubtitleChanges) {
    // 复用第一条已有视频；每条字幕各画一行 drawtext，位置固定在底部居中。
    const existingVideoPath = Object.values(mediaSelections)[0];
    if (existingVideoPath && existsSync(existingVideoPath)) {
      try {
        const subtitleFilter = timeline.items
          .filter((item) => item.requiredLayers.includes("subtitle"))
          .map((_, idx) => {
            return `drawtext=text='Subtitle ${idx + 1}':x=(w-text_w)/2:y=h-th-40:fontsize=28:fontcolor=white:box=1:boxcolor=black@0.5`;
          })
          .join(",");

        await runFfmpeg([
          "-y",
          "-i",
          existingVideoPath,
          "-vf",
          subtitleFilter || "null",
          "-c:v",
          "libx264",
          "-c:a",
          "copy",
          "-movflags",
          "+faststart",
          outputPath,
        ]);
      } catch {
        // ffmpeg 报错一律按可重试处理：可能只是源文件暂时读不到，重跑成本由调用方决定。
        return productionError("reference_unavailable", "ffmpeg_subtitle_overlay_failed", {
          recoverable: true,
          details: { outputPath },
        });
      }
    }
  } else {
    // 完整渲染：按 `buildFfmpegArgs` 拼滤镜图与输入。
    const args = buildFfmpegArgs(timeline, mediaSelections, outputPath);
    try {
      await runFfmpeg(args);
    } catch {
      return productionError("reference_unavailable", "ffmpeg_render_failed", {
        recoverable: true,
        details: { outputPath },
      });
    }
  }

  // 校验产物：ffmpeg 成功退出不代表文件可用，空文件同样按失败处理。
  try {
    const stats = await stat(outputPath);
    if (!stats.isFile() || stats.size <= 0) {
      return productionError("reference_unavailable", "render_output_empty_or_missing", {
        recoverable: true,
        details: { outputPath },
      });
    }

    const contentHash = await computeContentHash(outputPath);

    // 宽高与轨道数按固定口径写死：输出固定 1920x1080 加视频/音频两轨，
    // 不读 `timeline.spec`（见 findings）。
    const widthPx = 1920;
    const heightPx = 1080;

    // 轨道计数只看时间线是否声明了音轨，与滤镜图实际产出保持一致。
    const hasAudio = timeline.items.some((item) => item.audioTracks.length > 0);
    const trackCount = 1 + (hasAudio ? 1 : 0);

    const artifact: ArtifactRef = {
      artifactId: `art_${randomUUID().slice(0, 12)}`,
      kind: "main",
      candidateId: null,
      timelineId: timeline.deliverableId,
      planRevision: plan.revision,
      contentHash,
      location: { kind: "local_path", value: outputPath },
      durationMs: timeline.totalDurationMs,
      widthPx,
      heightPx,
      fps: timeline.fps,
      tracks: hasAudio ? ["video", "audio"] : ["video"],
      gateRef: null,
      derivedFrom: null,
    };

    return productionOk(artifact);
  } catch (error) {
    return productionError("reference_unavailable", "render_output_verification_failed", {
      recoverable: true,
      details: { outputPath, error: String(error) },
    });
  }
}
