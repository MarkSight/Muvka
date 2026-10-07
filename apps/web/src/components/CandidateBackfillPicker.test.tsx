/**
 * 「从其他镜头采用」列表：每项显示「第 N 镜 · 候选 K」，裸候选 id 只进 `data-candidate-id`（F-142）。
 * 夹具取真实形态：候选只有 trackId / createdAt / state / 项目相对 filePath，没有轨序号。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CandidateBackfillPicker } from "./CandidateBackfillPicker";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en }) };
});

const t = DICTIONARIES.en;

/** 取出标签 class 属性里的类名列表。 */
function classesOf(tag: string) {
  return (tag.match(/class="([^"]*)"/)?.[1] ?? "").split(/\s+/);
}

function candidate(id: string, trackId: string, createdAt: number, state = "succeeded") {
  return {
    id,
    trackId,
    state,
    createdAt,
    filePath: state === "succeeded" ? `media/${id}.mp4` : null,
  };
}

const candidates = [
  candidate("cnd_aaaaaaaa", "trk_b", 100),
  candidate("cnd_bbbbbbbb", "trk_b", 300),
  candidate("cnd_cccccccc", "trk_b", 200, "failed"),
  candidate("cnd_dddddddd", "trk_a", 50),
  candidate("cnd_eeeeeeee", "trk_cur", 10),
];

describe("CandidateBackfillPicker", () => {
  it("按钮标签含第 N 镜与候选序号，且不显示裸 cnd_ id", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={candidates}
        currentTrackId="trk_cur"
        trackOrders={{ trk_a: 0, trk_b: 6, trk_cur: 2 }}
        onPick={() => {}}
        defaultExpanded
      />,
    );
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).toContain("Shot 1 · Candidate 1");
    // 失败候选占序号（按创建时间 100/200/300），可采用的是第 1 与第 3 个。
    expect(text).toContain("Shot 7 · Candidate 1");
    expect(text).toContain("Shot 7 · Candidate 3");
    expect(text).not.toContain("cnd_");
    expect(html).toContain('data-candidate-id="cnd_aaaaaaaa"');
    expect(html).not.toContain("cnd_eeeeeeee");
    expect(html).not.toContain("cnd_cccccccc");
  });

  it("按来源镜头升序分组，并显示总数", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={candidates}
        currentTrackId="trk_cur"
        trackOrders={{ trk_a: 0, trk_b: 6, trk_cur: 2 }}
        onPick={() => {}}
      />,
    );
    const text = html.replace(/<[^>]+>/g, " ");
    expect(text).toContain(t.backfillTotalCount.replace("{count}", "3"));
    expect(text.indexOf("Shot 1 · 1 candidates")).toBeLessThan(
      text.indexOf("Shot 7 · 2 candidates"),
    );
  });

  it("候选很多时分组默认折叠，不挂载条目", () => {
    const many = Array.from({ length: 12 }, (_, i) => candidate(`cnd_${i}0000000`, "trk_b", i));
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={many}
        currentTrackId="trk_cur"
        trackOrders={{ trk_b: 1 }}
        onPick={() => {}}
      />,
    );
    expect(html).toContain("Shot 2 · 12 candidates");
    expect(html).not.toContain("data-candidate-id");
  });

  it("未知轨序号时退回「其他镜头」，仍不显示 id", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={candidates}
        currentTrackId="trk_cur"
        onPick={() => {}}
        defaultExpanded
      />,
    );
    expect(html.replace(/<[^>]+>/g, " ")).toContain("Other shot · Candidate 1");
    expect(html).not.toMatch(/>\s*cnd_/);
  });

  it("未传 trackOrders 时从 episode-tracks 查询缓存取轨序号", () => {
    const client = new QueryClient();
    client.setQueryData(["episode-tracks", "prj_1", "sep_1"], {
      tracks: [
        { id: "trk_a", order: 3 },
        { id: "trk_b", order: 4 },
      ],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <CandidateBackfillPicker
          candidates={candidates}
          currentTrackId="trk_cur"
          onPick={() => {}}
          defaultExpanded
        />
      </QueryClientProvider>,
    );
    expect(html.replace(/<[^>]+>/g, " ")).toContain("Shot 4 · Candidate 1");
  });

  it("没有可采用候选时显示空态", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker candidates={[]} currentTrackId="trk_cur" onPick={() => {}} />,
    );
    expect(html).toContain(t.empty);
  });

  it("行高容纳缩略图：行 h-auto + min-h-12，缩略图固定 w-10 h-10 且垂直居中", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={candidates}
        currentTrackId="trk_cur"
        trackOrders={{ trk_a: 0, trk_b: 6 }}
        projectId="prj_1"
        onPick={() => {}}
        defaultExpanded
      />,
    );
    const row = html.match(/<button[^>]*data-candidate-id="cnd_aaaaaaaa"[^>]*>/)?.[0] ?? "";
    // btn-xs 固定 1.5rem 高，会让 40px 缩略图溢出压住下一组标题，所以行必须改成自适应高度。
    const rowClasses = classesOf(row);
    expect(rowClasses).toContain("!h-auto");
    expect(rowClasses).toContain("min-h-12");
    expect(rowClasses).toContain("items-center");
    const thumb = html.match(/<span[^>]*class="[^"]*w-10[^"]*"[^>]*>/)?.[0] ?? "";
    expect(classesOf(thumb)).toEqual(expect.arrayContaining(["w-10", "h-10"]));
  });

  it("列表容器有底部 padding，滚动到底最后一行完整可见", () => {
    const html = renderToStaticMarkup(
      <CandidateBackfillPicker
        candidates={candidates}
        currentTrackId="trk_cur"
        trackOrders={{ trk_a: 0, trk_b: 6 }}
        onPick={() => {}}
        defaultExpanded
      />,
    );
    const list = html.match(/<div[^>]*data-testid="candidate-backfill-list"[^>]*>/)?.[0] ?? "";
    expect(classesOf(list)).toContain("pb-3");
    expect(list).toContain("overflow-y-auto");
  });
});
