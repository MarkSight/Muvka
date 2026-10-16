import { storyboards } from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  KIT_PROJECT_ID,
  addTrack,
  addTtsLines,
  makeAssemblyDb,
  previewTimelineForTrack,
  selectTtsPremix,
} from "./__fixtures__/deliveryAssemblyKit";
import { getDeliveryTimeline } from "./deliveryTimeline";

const context = {
  projectId: KIT_PROJECT_ID,
  actor: "system" as const,
  source: "task" as const,
  operationId: "timeline-dialogue",
};

function seedTimeline() {
  const db = makeAssemblyDb();
  const { trackId, storyboardId } = addTrack(db, 1, {
    dialogueLines: 1,
    audioPath: "storage/audio/mix_a.wav",
  });
  addTtsLines(db, storyboardId, "task_a", [1000]);
  selectTtsPremix(db, storyboardId, "task_a");
  return { db, storyboardId, timelineId: previewTimelineForTrack(db, trackId, "ep:dialogue") };
}

const status = (seed: ReturnType<typeof seedTimeline>) => {
  const result = getDeliveryTimeline(seed.db, context, seed.timelineId);
  if (!result.ok) throw new Error(result.message);
  return result.value;
};

describe("时间线源指纹纳入对白身份（D-507、B-507-tts-stale）", () => {
  it("没有变化时不过期", () => {
    const seed = seedTimeline();
    expect(status(seed).stale).toBe(false);
  });

  it("重做 TTS 并采用新预混让时间线过期", () => {
    const seed = seedTimeline();
    addTtsLines(seed.db, seed.storyboardId, "task_b", [1000], 20);
    selectTtsPremix(seed.db, seed.storyboardId, "task_b");
    expect(status(seed)).toMatchObject({ effectiveStatus: "stale", stale: true });
  });

  it("预混配音文件变化让时间线过期", () => {
    const seed = seedTimeline();
    seed.db
      .update(storyboards)
      .set({ audioPath: "storage/audio/mix_b.wav" })
      .where(eq(storyboards.id, seed.storyboardId))
      .run();
    expect(status(seed).stale).toBe(true);
  });

  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it("regression: 仅有新配音半批不使旧选中时间线过期（2026-10-16）", () => {
    const seed = seedTimeline();
    const before = status(seed);

    addTtsLines(seed.db, seed.storyboardId, "task_partial", [1500], 30);
    const after = status(seed);

    expect(after).toMatchObject({ effectiveStatus: "preview", stale: false });
    expect(after.timeline.sourceFingerprint).toBe(before.timeline.sourceFingerprint);
  });
});
