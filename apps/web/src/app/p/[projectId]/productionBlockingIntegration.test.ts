/**
 * 制作页走位编辑器接线的 tripwire（D-010/D-006，F03-002）。
 *
 * 为什么读源码而不是渲染：这个超大客户端页面在本仓库没有 jsdom 环境（见
 * productionCameraControl.test.ts），所以沿用既有的源码 tripwire 约定：断言接线存在，
 * 且既有运镜控件只被追加、从未被重排（B3）。
 * 守护的契约：`BlockingEditor` 接到分镜 PATCH 端点；保存成功复用既有的失效路径、
 * 与运镜/运动区域编辑同一个 mutation；保存失败把乐观写入回滚到变更前快照；
 * 冲突标记可见；`CameraPresetControl` → `MotionRegionBrush` → `BlockingEditor`
 * 的渲染顺序不得变。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("production page blocking-editor integration", () => {
  const text = readFileSync(
    fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
    "utf8",
  );

  it("embeds BlockingEditor wired to the storyboard PATCH endpoint", () => {
    expect(text).toContain("BlockingEditor");
    expect(text).toContain("storyboardId: track.storyboardId, blocking: next");
  });

  it("保存成功: reuses the existing invalidate-on-success path for blocking edits, same mutation as camera/motion edits", () => {
    const editStoryboardBlock = text.slice(
      text.indexOf("const editStoryboard = useMutation"),
      text.indexOf("const backfill = useMutation"),
    );
    expect(editStoryboardBlock).toContain("onSuccess: () => invalidate()");
  });

  it("保存失败回滚: an optimistic write is rolled back to the pre-mutation snapshot on error", () => {
    const editStoryboardBlock = text.slice(
      text.indexOf("const editStoryboard = useMutation"),
      text.indexOf("const backfill = useMutation"),
    );
    expect(editStoryboardBlock).toContain("const previous = queryClient.getQueryData");
    expect(editStoryboardBlock).toContain(
      "queryClient.setQueryData(trackQueryKey, context.previous)",
    );
  });

  it("冲突标记可见: renders blockingCameraConflict when mergeCameraDirectives reports a conflict", () => {
    expect(text).toContain("mergeCameraDirectives(");
    expect(text).toContain("t.blockingCameraConflict");
  });

  it("B3: does not reorder the pre-existing camera/motion controls — BlockingEditor is appended after them", () => {
    const cameraIndex = text.indexOf("<CameraPresetControl");
    const motionIndex = text.indexOf("<MotionRegionBrush");
    const blockingIndex = text.indexOf("<BlockingEditor");
    expect(cameraIndex).toBeGreaterThan(0);
    expect(motionIndex).toBeGreaterThan(cameraIndex);
    expect(blockingIndex).toBeGreaterThan(motionIndex);
  });
});
