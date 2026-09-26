/**
 * 把创作方案映射成交付时间线：逐镜头给出剪辑入出点、音轨、字幕与叠加层。
 *
 * 数据通道：方案的交付物定义 + 已批准的候选选择（`TimelineSourceSelection`）→ `buildDeliveryTimeline`
 * → 生产渲染端口（`productionRender` 出滤镜图与 ffmpeg 参数）与交付时间线持久化（`deliveryTimeline`）。
 * 纯函数，不查库也不写库；持久化由 `previewDeliveryTimeline` / `startDeliveryTimeline` 负责。
 *
 * 时间语义（D-019）：
 *   1. 时间点与时长都是整数毫秒，镜头区间是左闭右开 `[inMs, outMs)`，`outMs <= inMs` 直接失败；
 *   2. 剪辑时长与生成时长是两个量：一个生成组可以被切成多个镜头，一个镜头也可以只取长素材的一段，
 *      区间由方案显式给出，不从行数或「轨上最新的候选」推断；
 *   3. 帧号用有理数 fps 换算（{@link formatTimelineFrame}），不按浮点 fps 累加。
 *
 * 交付完成度按方案声明的交付物集合衡量（{@link evaluateDeliveryCompletion}），不按已存在的产物数量衡量。
 */
import {
  type ProductionResult,
  type RationalFps,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { DeliveryTimelineItemInput } from "./deliveryTimeline";

/** 某个生成组最终选用的媒体：谁批准的哪一条，以及它的时长与音轨情况。 */
export interface TimelineSourceSelection {
  /** 媒体来自哪个生成组；用的是方案里的稳定 id，不是数组下标。 */
  groupId: string;
  /** 实际使用的那个候选（某一条已批准的成片）。 */
  candidateId: string;
  /** 所选媒体的内容哈希；选择过期时不得据此合成。 */
  contentHash: string;
  /** 源素材的完整时长，整数毫秒；镜头区间必须落在它之内。 */
  sourceDurationMs: number;
  /**
   * 源视频容器里是否自带音轨（例如带音频的生成结果）。为 true 时合成器可以直接从视频文件读声音，
   * 不必另挂音频文件。
   */
  hasNativeAudio?: boolean;
}

/** 方案里的一个镜头：剪哪一段、要哪些图层与音轨。 */
export interface PlanTimelineShot {
  shotId: string;
  groupId: string;
  /** 该镜头在成片里的剪辑区间，单位毫秒，左闭右开。 */
  edit: { inMs: number; outMs: number };
  /** 该镜头必需的叠加层，如 subtitle / cta_overlay / qr；渲染按它决定是否出图层。 */
  requiredLayers: string[];
  /**
   * 挂在该镜头上的音轨，如 dialogue / narration / music。
   * `kind="native"` 表示声音就在源视频里：此时应省略 `path`，合成器直接从视频文件读音频。
   */
  audioTracks: Array<{
    kind: "dialogue" | "narration" | "music" | "sfx" | "native";
    lineId?: string;
    /** 已落盘的音频文件；缺省表示用源视频自带声音。 */
    path?: string;
    startMs?: number;
    endMs?: number;
    volume?: number;
  }>;
  /** 烧进画面的字幕；时间相对本镜头的源区间，不是成片时间轴。 */
  subtitleCues?: Array<{ lineId: string; startMs: number; endMs: number; text: string }>;
  /** 交给合成器的确定性叠加层（图或文字）。 */
  overlays?: Array<{
    kind: "image" | "text";
    path?: string;
    text?: string;
    startMs?: number;
    endMs?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }>;
  /** 确定性叠加层用的安全边距提示（单值，单位由渲染侧定义）。 */
  safeArea?: { margin: number };
}

/** 方案里的一个交付物：按什么帧率与输出规格出片。 */
export interface PlanTimelineDeliverable {
  deliverableId: string;
  kind: "main" | "episode" | "variant" | "attachment";
  fps: RationalFps;
  /** 合成器必须遵守的输出规格；宽高是像素且必须为正整数。 */
  spec: { widthPx: number; heightPx: number; container: "mp4" | "mov" | "webm" | "gif" };
  shots: PlanTimelineShot[];
}

/** 构建一个交付物时间线的输入。 */
export interface BuildTimelineInput {
  deliverable: PlanTimelineDeliverable;
  /** 按 `groupId` 索引的选择；必须覆盖 shots 用到的每个组，否则整次构建失败。 */
  selections: Record<string, TimelineSourceSelection>;
}

/**
 * 校验通过后的交付时间线条目：在持久化输入之外多带渲染侧要用的镜头标识与图层信息。
 * `inMs`/`outMs`/`audio`/`subtitle`/`overlay` 来自 `DeliveryTimelineItemInput`，是落库的形状。
 */
export interface PlannedTimelineItem extends DeliveryTimelineItemInput {
  shotId: string;
  groupId: string;
  candidateId: string;
  contentHash: string;
  /** 渲染侧读这个字段决定出哪些图层（`audio.tracks` 只落库）。 */
  requiredLayers: string[];
  /** 渲染侧读的音轨副本，内容与 `audio.tracks` 相同。 */
  audioTracks: Array<{
    kind: string;
    lineId?: string;
    path?: string;
    startMs?: number;
    endMs?: number;
    volume?: number;
  }>;
  /** 原样带出方案里的字幕定义；渲染侧只按 `requiredLayers` 是否含 `subtitle` 决定烧字幕，不读这里的时间码。 */
  subtitleCues: Array<{ lineId: string; startMs: number; endMs: number; text: string }>;
  /** 原样带出方案里的叠加层定义；渲染侧当前未读取。 */
  overlays: Array<{
    kind: "image" | "text";
    path?: string;
    text?: string;
    startMs?: number;
    endMs?: number;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }>;
}

/** 一个交付物的完整时间线；`items` 的顺序就是成片顺序。 */
export interface PlannedTimeline {
  deliverableId: string;
  fps: RationalFps;
  /** 输出尺寸与容器；渲染以它为准，不重新推断。 */
  spec: PlanTimelineDeliverable["spec"];
  /** 成片总时长，整数毫秒，等于各镜头剪辑区间长度之和（与源素材时长无关）。 */
  totalDurationMs: number;
  items: PlannedTimelineItem[];
  /**
   * 方案引用到、但没有有效选择的组 id。
   * 成功分支恒为空数组：缺选择会先以 `reference_unavailable` 整体失败，字段留着让调用方统一处理。
   */
  missingSelections: string[];
}

/**
 * 为一个交付物构建时间线条目，纯函数。
 *
 * 失败分类（先整体校验、再组装，任何一处不合法都不产出半份时间线）：
 *   - `invalid_input`：交付物缺少 `deliverableId`/`fps`/`spec`，宽高不是正整数，或一个镜头都没有；
 *   - `out_of_range`：某镜头的区间不是整数、`outMs <= inMs`，或超出所选源素材的 `sourceDurationMs`；
 *   - `reference_unavailable`：有镜头用到的生成组没有选择，details 里给去重后的组 id。
 *
 * 源素材带原生音频且镜头自己没声明 `native` 轨时，会补一条覆盖整个剪辑区间的 `native` 轨。
 */
export function buildDeliveryTimeline(
  input: BuildTimelineInput,
): ProductionResult<PlannedTimeline> {
  const { deliverable, selections } = input;
  if (
    !deliverable ||
    !deliverable.deliverableId ||
    !deliverable.fps ||
    !deliverable.spec ||
    !Number.isInteger(deliverable.spec.widthPx) ||
    deliverable.spec.widthPx <= 0 ||
    !Number.isInteger(deliverable.spec.heightPx) ||
    deliverable.spec.heightPx <= 0
  ) {
    return productionError("invalid_input", "deliverable_spec_required");
  }
  if (deliverable.shots.length === 0) {
    return productionError("invalid_input", "deliverable has no shots to compose");
  }
  // 第一遍只校验，不组装：任何一处非法区间都让整次构建失败，不产出半份时间线。
  const missingSelections: string[] = [];
  for (const shot of deliverable.shots) {
    const selection = selections[shot.groupId];
    if (!selection) {
      missingSelections.push(shot.groupId);
      continue;
    }
    if (
      !Number.isInteger(shot.edit.inMs) ||
      !Number.isInteger(shot.edit.outMs) ||
      !Number.isInteger(selection.sourceDurationMs) ||
      selection.sourceDurationMs < 0 ||
      shot.edit.inMs < 0 ||
      shot.edit.outMs <= shot.edit.inMs ||
      shot.edit.outMs > selection.sourceDurationMs
    ) {
      return productionError(
        "out_of_range",
        `shot ${shot.shotId} edit range exceeds its source media`,
        {
          details: {
            shotId: shot.shotId,
            inMs: shot.edit.inMs,
            outMs: shot.edit.outMs,
            sourceDurationMs: selection.sourceDurationMs,
          },
        },
      );
    }
  }
  if (missingSelections.length > 0) {
    return productionError("reference_unavailable", "selected groups have no approved candidate", {
      details: { missingSelections: [...new Set(missingSelections)] },
    });
  }

  const items: PlannedTimelineItem[] = [];
  let cursor = 0;
  for (const shot of deliverable.shots) {
    const selection = selections[shot.groupId];
    if (!selection) continue; // 缺选择在上面已整体失败，这里只做类型收窄
    const durationMs = shot.edit.outMs - shot.edit.inMs;

    // 音轨 = 方案显式声明的轨，加上源视频自带声音的标记；镜头自己声明了 native 轨就不再补，
    // 避免同一条音轨被合成两次。
    const audioTracks = [...shot.audioTracks];
    if (selection.hasNativeAudio && !audioTracks.some((at) => at.kind === "native")) {
      audioTracks.push({ kind: "native", startMs: shot.edit.inMs, endMs: shot.edit.outMs });
    }

    items.push({
      scriptEpisodeId: input.deliverable.deliverableId,
      videoTrackId: shot.groupId,
      selectedCompositeId: selection.candidateId,
      inMs: shot.edit.inMs,
      outMs: shot.edit.outMs,
      audio: { tracks: audioTracks, safeAreaMargin: shot.safeArea?.margin ?? 0 },
      shotId: shot.shotId,
      groupId: shot.groupId,
      candidateId: selection.candidateId,
      contentHash: selection.contentHash,
      requiredLayers: [...shot.requiredLayers],
      audioTracks,
      subtitleCues: shot.subtitleCues ? [...shot.subtitleCues] : [],
      overlays: shot.overlays ? [...shot.overlays] : [],
      // 门禁运行 id 不由本模块产生；落库前必须由调用方回填，交付时间线的校验要求它非空。
      gateRunIds: [],
    });
    cursor += durationMs;
  }

  return productionOk({
    deliverableId: deliverable.deliverableId,
    fps: deliverable.fps,
    spec: deliverable.spec,
    totalDurationMs: cursor,
    items,
    missingSelections: [],
  });
}

/**
 * 按方案声明的应交付集合判断交付是否完成。
 *
 * 完成条件是两个列表都为空：每个应交交付物都有合成结果，且合成结果覆盖了该交付物的全部镜头与必需图层。
 * 只交了部分镜头/图层记为 `incompleteDeliverables`；完全没合成的记为 `missingDeliverables`。
 * 方案里没声明的交付物（不在 `expectedDeliverableIds` 内）不参与判定；`planShotIds` /
 * `planRequiredLayers` 里缺某个交付物的键时按「没有期望」处理（不作为不完整理由）。
 */
export function evaluateDeliveryCompletion(input: {
  expectedDeliverableIds: readonly string[];
  composed: ReadonlyArray<{
    deliverableId: string;
    coveredShotIds: readonly string[];
    requiredLayers: readonly string[];
  }>;
  planRequiredLayers: Readonly<Record<string, readonly string[]>>;
  planShotIds: Readonly<Record<string, readonly string[]>>;
}): { complete: boolean; missingDeliverables: string[]; incompleteDeliverables: string[] } {
  const missingDeliverables = input.expectedDeliverableIds.filter(
    (id) => !input.composed.some((entry) => entry.deliverableId === id),
  );
  const incompleteDeliverables: string[] = [];
  for (const entry of input.composed) {
    if (!input.expectedDeliverableIds.includes(entry.deliverableId)) continue;
    const expectedShots = input.planShotIds[entry.deliverableId] ?? [];
    const missingShot = expectedShots.filter((shot) => !entry.coveredShotIds.includes(shot));
    const expectedLayers = input.planRequiredLayers[entry.deliverableId] ?? [];
    const missingLayer = expectedLayers.filter((layer) => !entry.requiredLayers.includes(layer));
    if (missingShot.length > 0 || missingLayer.length > 0)
      incompleteDeliverables.push(entry.deliverableId);
  }
  return {
    complete: missingDeliverables.length === 0 && incompleteDeliverables.length === 0,
    missingDeliverables,
    incompleteDeliverables,
  };
}

/**
 * 把时间点换成帧号，向下取整，并原样带回 fps。
 *
 * 用有理数 fps 算：`floor(timeMs * num / (den * 1000))`，非整数帧率（如 24000/1001）不经过浮点 fps，
 * 长时间线也不会累积漂移。`timeMs` 从 0 起；负值会得到负帧号，调用方不得传。
 */
export function formatTimelineFrame(
  fps: RationalFps,
  timeMs: number,
): { frame: number; fps: RationalFps } {
  const frame = Math.floor((timeMs * fps.num) / (fps.den * 1000));
  return { frame, fps };
}
