/**
 * 分集打包下载的选片解析，以及归档路由的源码 tripwire 测试（D-013）。
 *
 * 为何用源码断言而不是运行时断言：这里守的是「归档路由先把范围限定到项目，再限定到分集与请求的轨道 id；
 * 每条媒体路径都必须过 `resolveLocalMedia` 这道共享闸门」这类路由内部的接线方式。要在运行时观察到它，
 * 得把请求真打进 Next 路由；直接读路由源码更快，改错接线时立刻失败。
 *
 * 守护的契约：`resolveTrackTake`/`planTrackArchive`/`downloadableTrackIds` 的选片规则——手选优先、
 * 只有唯一完成片段时才回退、多个未手选片段不猜、没有可用片段的轨道进 skippedTrackIds；路由按项目隔离、
 * 媒体闸门失败即跳过、zip 以附件形式返回。
 *
 * 来源：docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 分支表第 11～16 行；D-013、D-014。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ArchiveCandidateInput,
  type ArchiveTrackInput,
  downloadableTrackIds,
  planTrackArchive,
  resolveTrackTake,
} from "./trackArchiveSelection";

/** 被扫描的归档路由源码（含注释）；改这个路由前先读本文件。 */
const routeSource = readFileSync(
  fileURLToPath(
    new URL("../../app/api/projects/[projectId]/tracks/archive/route.ts", import.meta.url),
  ),
  "utf8",
);

/** 造一条轨道 fixture；`selectedCandidateId` 为 null 表示用户没手选。 */
function track(
  id: string,
  order: number,
  selectedCandidateId: string | null = null,
): ArchiveTrackInput {
  return { id, order, selectedCandidateId, state: "succeeded" };
}
/** 造一条候选片段 fixture；`filePath` 为 null 表示没有落盘文件，`createdAt` 固定 1。 */
function take(
  id: string,
  trackId: string,
  filePath: string | null,
  state = "succeeded",
): ArchiveCandidateInput {
  return { id, trackId, filePath, state, createdAt: 1 };
}

describe("track take resolution", () => {
  it("uses the chosen candidate", () => {
    const t = track("t1", 0, "c2");
    const resolved = resolveTrackTake(t, [
      take("c1", "t1", "storage/videos/a.mp4"),
      take("c2", "t1", "storage/videos/b.mp4"),
    ]);
    expect(resolved?.id).toBe("c2");
  });

  it("falls back to a lone finished take when nothing was chosen", () => {
    const resolved = resolveTrackTake(track("t1", 0), [
      take("c1", "t1", "storage/videos/a.mp4"),
      take("c2", "t1", null, "failed"),
    ]);
    expect(resolved?.id).toBe("c1");
  });

  it("never guesses between several unchosen takes", () => {
    const resolved = resolveTrackTake(track("t1", 0), [
      take("c1", "t1", "storage/videos/a.mp4"),
      take("c2", "t1", "storage/videos/b.mp4"),
    ]);
    expect(resolved).toBeNull();
  });

  it("skips a track whose only takes failed", () => {
    expect(
      resolveTrackTake(track("t1", 0), [
        take("c1", "t1", null, "failed"),
        take("c2", "t1", null, "failed"),
      ]),
    ).toBeNull();
  });

  it("ignores candidates belonging to other tracks", () => {
    expect(resolveTrackTake(track("t1", 0), [take("c1", "t9", "storage/videos/a.mp4")])).toBeNull();
  });
});

describe("archive plan", () => {
  it("row 11: only tracks with a finished take contribute entries", () => {
    const plan = planTrackArchive({
      tracks: [track("t1", 0, "c1"), track("t2", 1), track("t3", 2, "c3")],
      candidates: [
        take("c1", "t1", "storage/videos/a.mp4"),
        take("c3", "t3", "storage/videos/c.mov"),
      ],
      episodeLabel: "EP03",
    });
    expect(plan.entries.map((e) => e.name)).toEqual(["EP03-01.mp4", "EP03-03.mov"]);
    expect(plan.skippedTrackIds).toEqual(["t2"]);
  });

  it("names entries in shooting order with zero padding", () => {
    // 12 条是为了跨过两位数序号，同时验证补零到两位、按 order 而不是数组顺序编号。
    const tracks = Array.from({ length: 12 }, (_, i) => track(`t${i}`, 11 - i, `c${i}`));
    const candidates = tracks.map((t, i) => take(`c${i}`, t.id, "storage/videos/x.mp4"));
    const plan = planTrackArchive({ tracks, candidates, episodeLabel: "EP01" });
    expect(plan.entries.map((e) => e.name)).toEqual([
      "EP01-01.mp4",
      "EP01-02.mp4",
      "EP01-03.mp4",
      "EP01-04.mp4",
      "EP01-05.mp4",
      "EP01-06.mp4",
      "EP01-07.mp4",
      "EP01-08.mp4",
      "EP01-09.mp4",
      "EP01-10.mp4",
      "EP01-11.mp4",
      "EP01-12.mp4",
    ]);
  });

  it("keeps an unknown extension out of the archive name", () => {
    const plan = planTrackArchive({
      tracks: [track("t1", 0, "c1")],
      candidates: [take("c1", "t1", "storage/videos/no-extension")],
      episodeLabel: "EP01",
    });
    expect(plan.entries[0]?.name).toBe("EP01-01.mp4");
  });

  it("row 15: nothing downloadable produces an empty plan", () => {
    const plan = planTrackArchive({
      tracks: [track("t1", 0)],
      candidates: [take("c1", "t1", null, "failed")],
      episodeLabel: "EP01",
    });
    expect(plan.entries).toEqual([]);
    expect(plan.skippedTrackIds).toEqual(["t1"]);
  });

  it("counts the same tracks the button shows", () => {
    const tracks = [track("t1", 0, "c1"), track("t2", 1)];
    const candidates = [take("c1", "t1", "storage/videos/a.mp4")];
    expect(downloadableTrackIds(tracks, candidates)).toEqual(["t1"]);
  });
});

describe("archive route wiring (source tripwire)", () => {
  it("scopes by project first, then episode and requested ids", () => {
    expect(routeSource).toContain("requireProject(projectId)");
    expect(routeSource).toContain("eq(videoTracks.projectId, projectId)");
    expect(routeSource).toContain("eq(videoTracks.scriptEpisodeId, scriptEpisodeId)");
    expect(routeSource).toContain("inArray(videoTracks.id, requestedIds)");
  });

  it("row 13/14: every path goes through the shared media gate and skips on failure", () => {
    expect(routeSource).toContain(
      'import { resolveLocalMedia } from "@/lib/server/localMediaResolve"',
    );
    expect(routeSource).toContain(
      "const resolved = resolveLocalMedia(entry.filePath, roots, projectId);",
    );
    expect(routeSource).toContain("skipped += 1;");
    expect(routeSource).toContain('{ error: "no_media" }');
  });

  it("streams the archive as an attachment", () => {
    expect(routeSource).toContain('"Content-Type": "application/zip"');
    expect(routeSource).toContain("attachment; filename=");
    expect(routeSource).toContain("createZipStream(planZipEntries(readable))");
  });
});
