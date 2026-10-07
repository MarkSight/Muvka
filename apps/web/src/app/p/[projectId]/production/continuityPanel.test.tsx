/**
 * 制作页连贯性闭环的验收：运行时渲染 + 页面接线 tripwire 两半。
 *
 * 前半用 `renderToStaticMarkup` 真渲染 `ContinuityPanel`：五种审计状态（pass /
 * warning / unverifiable / blocked / unavailable）都要出状态名、服务端原因与修复
 * 入口，三语字典文案都要落地。后半读 `production/page.tsx` 源码断言接线存在
 * （panel、actions 模块、失效调用）——页面是超大客户端组件，渲染它要备齐整套
 * 查询与 SSE，接线这类结构事实用源码文本断言更直接。
 * 守护的契约：策略/binding 渲染与 mutation 成功后的查询失效口径；保存 409 `version_conflict`
 * 时失效 continuity 键拿回最新版本并显示专用三语文案；确认后只重试
 * `continuity_confirmation_required` 的失败轨；生成成功同时失效 tasks、
 * episode-tracks 与 continuity-audit 三个 key。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  status: "pass" as "pass" | "warning" | "unverifiable" | "blocked" | "unavailable",
  dictionary: {} as Record<string, string>,
  queryState: "ready" as "ready" | "loading" | "error",
  mutations: [] as Array<Record<string, any>>,
  invalidations: [] as unknown[][],
  apiCalls: [] as Array<[string, unknown]>,
  /** 三个 mutation 共用的失败态：null = 全部成功；用于驱动错误分支的渲染与回调。 */
  mutationError: null as Error | null,
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: "en", t: harness.dictionary, setLocale: vi.fn() }),
}));

vi.mock("@/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(async () => true), dialog: null }),
}));

vi.mock("@/lib/api", () => ({
  api: vi.fn(async (path: string, options?: unknown) => {
    harness.apiCalls.push([path, options]);
    return {};
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    invalidateQueries: ({ queryKey }: { queryKey: unknown[] }) => {
      harness.invalidations.push(queryKey);
    },
  }),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    harness.queryState === "loading"
      ? { isLoading: true, isError: false }
      : harness.queryState === "error"
        ? { isLoading: false, isError: true }
        : queryKey[0] === "continuity"
          ? {
              data: {
                continuity: {
                  policy: "manual",
                  enforcement: "warn",
                  version: 3,
                  bindings: [
                    {
                      characterAssetId: "character-a",
                      boundAssetKind: "asset",
                      boundAssetId: "asset-a",
                    },
                  ],
                },
              },
              isLoading: false,
              isError: false,
            }
          : {
              data: {
                audit: {
                  status: harness.status,
                  items:
                    harness.status === "pass"
                      ? []
                      : [
                          {
                            code: `continuity_${harness.status}`,
                            status: harness.status,
                            reason: "server reason",
                            remediation: "server repair",
                          },
                        ],
                },
              },
              isLoading: false,
              isError: false,
            },
  useMutation: (config: Record<string, any>) => {
    harness.mutations.push(config);
    return {
      mutate: vi.fn(),
      isPending: false,
      isError: harness.mutationError !== null,
      error: harness.mutationError,
    };
  },
}));

import { ContinuityPanel } from "@/components/ContinuityPanel";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import {
  invalidateEpisodeTrackGeneration,
  retryContinuityConfirmationFailures,
} from "./continuityPanelActions";

describe("Production 连贯性闭环集中验证", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    harness.dictionary = DICTIONARIES.en;
    harness.status = "pass";
    harness.queryState = "ready";
    harness.mutations.length = 0;
    harness.invalidations.length = 0;
    harness.apiCalls.length = 0;
    harness.mutationError = null;
  });

  it.each(["pass", "warning", "unverifiable", "blocked", "unavailable"] as const)(
    "真实渲染 %s 状态、服务端原因与修复入口",
    (status) => {
      harness.status = status;
      const html = renderToStaticMarkup(
        <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
      );
      expect(html).toContain(DICTIONARIES.en.continuityPanelAria);
      expect(html).toContain(
        DICTIONARIES.en[
          `continuityStatus${status[0]?.toUpperCase()}${status.slice(1)}` as keyof typeof DICTIONARIES.en
        ],
      );
      if (status === "pass") expect(html).toContain(DICTIONARIES.en.continuityAllChecksPassed);
      else {
        // 服务端自由文本收进默认折叠的「原文」，点开前不渲染（F-131）。
        expect(html).toContain(DICTIONARIES.en.deliveryGateOriginalText);
        expect(html).not.toContain("server reason");
        expect(html).not.toContain("server repair");
      }
    },
  );

  it.each(["en", "zh", "ja"] as const)("真实渲染 %s 连贯性稳定字典文案", (locale) => {
    harness.dictionary = DICTIONARIES[locale];
    harness.status = "blocked";
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    expect(html).toContain(DICTIONARIES[locale].continuityTitle);
    expect(html).toContain(DICTIONARIES[locale].continuityPolicyManual);
    expect(html).toContain(DICTIONARIES[locale].continuityEnforcementWarn);
    expect(html).toContain(DICTIONARIES[locale].continuityStatusBlocked);
    expect(html).toContain(DICTIONARIES[locale].deliveryGateOriginalText);
  });

  it("默认折叠：状态摘要在外，策略 / 绑定 / 审计明细都收进 details，原始码任何位置都不露", () => {
    harness.status = "blocked";
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    const detailsStart = html.indexOf("<details");
    expect(detailsStart).toBeGreaterThan(-1);
    const outside = html.slice(0, detailsStart);
    expect(outside).toContain(DICTIONARIES.en.continuityStatusBlocked);
    expect(outside).not.toContain("continuity_blocked");
    expect(outside).not.toContain("character-a");
    // 默认不展开
    expect(html.slice(detailsStart, html.indexOf(">", detailsStart))).not.toContain("open");
    // 技术详情里也不露原始码（F-131）：白话在折叠区内，原始码只会以 id 形式留在复制按钮上
    expect(html.slice(detailsStart)).not.toContain("continuity_blocked");
  });

  it("从稳定字典渲染加载与不可用分支", () => {
    harness.queryState = "loading";
    expect(
      renderToStaticMarkup(<ContinuityPanel projectId="project-a" episodeId="episode-a" />),
    ).toContain(DICTIONARIES.en.continuityLoading);
    harness.queryState = "error";
    expect(
      renderToStaticMarkup(<ContinuityPanel projectId="project-a" episodeId="episode-a" />),
    ).toContain(DICTIONARIES.en.continuityUnavailable);
  });

  it("真实渲染策略与 binding，并由成功 mutation 同时失效策略和审计查询", async () => {
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    expect(html).toContain("Manual");
    expect(html).toContain("Warn and require confirmation");
    expect(html).toContain("character-a → asset:asset-a");
    expect(harness.mutations).toHaveLength(3);

    await harness.mutations[0]?.mutationFn();
    harness.mutations[0]?.onSuccess();
    expect(harness.apiCalls[0]).toEqual([
      "/api/projects/project-a/episodes/episode-a/continuity",
      { method: "PATCH", json: { policy: "manual", enforcement: "warn", expectedVersion: 3 } },
    ]);
    expect(harness.invalidations).toEqual([
      ["continuity", "project-a", "episode-a"],
      ["continuity-audit", "project-a", "episode-a"],
    ]);
  });

  it("保存 409 版本冲突时显示专用文案并失效 continuity 键拿回最新版本", () => {
    harness.mutationError = new Error("version_conflict");
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    // 409 不再显示通用「操作失败」，换成可行动的三语专用文案。
    expect(html).toContain(DICTIONARIES.en.versionConflict);
    expect(html).not.toContain(DICTIONARIES.en.operationFailed);

    // onError 只失效策略键（版本号在这里），本地草稿交给组件的编辑中不回填语义保留。
    harness.invalidations.length = 0;
    harness.mutations[0]?.onError(new Error("version_conflict"));
    expect(harness.invalidations).toEqual([["continuity", "project-a", "episode-a"]]);
  });

  it("非版本冲突的保存错误仍显示通用操作失败文案", () => {
    harness.mutationError = new Error("request_failed_500");
    const html = renderToStaticMarkup(
      <ContinuityPanel projectId="project-a" episodeId="episode-a" />,
    );
    expect(html).toContain(DICTIONARIES.en.operationFailed);
    expect(html).not.toContain(DICTIONARIES.en.versionConflict);
  });

  it("Production 页面保留真实 panel 接线 tripwire", () => {
    const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
    expect(source).toContain("<WorkspaceAuxiliary>");
    expect(source).toContain(
      "<ContinuityPanel key={episodeId} projectId={projectId} episodeId={episodeId} />",
    );
    expect(source).toContain('from "./continuityPanelActions"');
    expect(source).toContain("invalidateEpisodeTrackGeneration(queryClient, projectId, episodeId)");
    expect(source).toContain("await retryContinuityConfirmationFailures(");
  });

  it("运行时确认后仅重试 confirmation_required 的失败轨", async () => {
    const confirm = vi.fn(async () => true);
    const retry = vi.fn();
    await retryContinuityConfirmationFailures(
      {
        taskIds: ["track-ok"],
        failures: [
          { code: "continuity_confirmation_required", trackId: "track-confirm" } as any,
          { code: "continuity_blocked", trackId: "track-blocked" } as any,
        ],
      },
      { trackIds: ["track-ok", "track-confirm", "track-blocked"], confirmed: false },
      confirm,
      "confirm continuity",
      retry,
    );
    expect(confirm).toHaveBeenCalledWith("confirm continuity");
    expect(retry).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledWith({ trackIds: ["track-confirm"], confirmed: true });
  });

  it("运行时生成成功会失效 tasks、episode tracks 与 continuity audit", () => {
    const invalidateQueries = vi.fn();
    invalidateEpisodeTrackGeneration({ invalidateQueries } as any, "project-a", "episode-a");
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ["tasks", "project-a"] });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["episode-tracks", "project-a", "episode-a"],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["continuity-audit", "project-a", "episode-a"],
    });
  });
});
