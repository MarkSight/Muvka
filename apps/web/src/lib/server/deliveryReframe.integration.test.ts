import { join } from "node:path";
import { type MarkArtLandDb, createDb, projects, runMigrations, users } from "@markartland/db";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DeliveryGateResolution } from "./dataObjects/deliveryGateCommands";
import { evaluateDeliveryGateAssertion } from "./deliveryGateAssertion";
import { DELIVERY_PROFILES } from "./deliveryProfiles";
import { readProjectDeliveryQuality } from "./deliveryQualityReadModel";
import {
  DeliveryReframeError,
  buildDeliveryReframePlan,
  executeDeliveryReframe,
  focalPointAt,
} from "./deliveryReframe";

const queryState = vi.hoisted(() => ({
  current: {
    isLoading: false,
    data: undefined as unknown,
    error: null as Error | null,
  },
}));

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/StageLoadingShell", () => ({
  LoadingPanel: ({ label }: { label: string }) => React.createElement("div", null, label),
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({ t: DICTIONARIES.en }),
  };
});
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => queryState.current,
  useMutation: () => ({ isPending: false, mutate: vi.fn(), error: null }),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "prj_reframe" }) }));

import DeliveryPage from "@/app/p/[projectId]/delivery/page";

const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "prj_reframe",
  actor: "system" as const,
  source: "task" as const,
  operationId: "delivery-reframe-integration-test",
};
const noReviewGates = { blocked: false, targetObjectIds: [], gates: [] };

function dbFixture(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({
      id: "usr_reframe",
      name: "Reframe user",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: context.projectId,
      userId: "usr_reframe",
      name: "Reframe project",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function gate(status: DeliveryGateResolution["status"] = "pass"): DeliveryGateResolution {
  if (status === "unchecked") return { applicability: "unchecked", status };
  return {
    applicability: "current",
    status,
    run: {
      id: "gate_reframe",
      projectId: context.projectId,
      candidateKind: "media_candidate",
      candidateId: "candidate_reframe",
      policyVersion: "delivery-v1",
      sourceFingerprint: "source-v1",
      status,
      manualDecision: null,
      completedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    },
    results: [],
  };
}

function gateAssertion(status: DeliveryGateResolution["status"] = "pass") {
  return evaluateDeliveryGateAssertion({ target: "delivery_asset" }, gate(status), noReviewGates);
}

function master(overrides: Record<string, unknown> = {}) {
  return {
    sourcePath: "/fixtures/master.mov",
    width: 1920,
    height: 1080,
    durationSec: 20,
    quality: "sufficient" as const,
    gateStatus: "pass" as const,
    ...overrides,
  };
}

function errorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof DeliveryReframeError) return error.code;
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("delivery_reframe_error_expected");
}

describe("交付重构集成：D-092、D-093、D-094、D-098", () => {
  it("声明 16:9/9:16 profile、codec 音频字幕绑定与可重算的安全区", () => {
    const landscape = DELIVERY_PROFILES["delivery-landscape-hd"];
    const portrait = DELIVERY_PROFILES["delivery-portrait-hd"];

    expect(landscape).toMatchObject({
      aspectRatio: "16:9",
      resolution: { width: 1920, height: 1080 },
      safeArea: { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
      spec: { video: { codecs: ["h264", "hevc"] }, audio: { codecs: ["aac"] } },
    });
    expect(portrait).toMatchObject({
      aspectRatio: "9:16",
      resolution: { width: 1080, height: 1920 },
      safeArea: { left: 0.08, right: 0.08, top: 0.1, bottom: 0.1 },
      spec: { subtitles: { required: true, validateCues: true } },
    });
  });

  it("保留 native 默认路径，并在未知 profile、非法 mode、质量不足或未知主片时 fail closed", () => {
    expect(buildDeliveryReframePlan({ profileId: "delivery-landscape-hd" })).toMatchObject({
      kind: "native_passthrough",
      safeArea: { x: 154, y: 86, width: 1612, height: 907 },
    });
    expect(errorCode(() => buildDeliveryReframePlan({ profileId: "delivery-square" }))).toBe(
      "delivery_profile_unknown",
    );
    expect(
      errorCode(() =>
        buildDeliveryReframePlan({
          profileId: "delivery-landscape-hd",
          mode: "automatic" as unknown as "native_generate",
        }),
      ),
    ).toBe("delivery_mode_invalid");
    expect(
      errorCode(() =>
        buildDeliveryReframePlan({
          profileId: "delivery-landscape-hd",
          mode: "master_reframe",
          master: master({ quality: "insufficient" }),
          outputPath: "/out.mp4",
        }),
      ),
    ).toBe("delivery_master_quality_insufficient");
    expect(
      errorCode(() =>
        buildDeliveryReframePlan({
          profileId: "delivery-landscape-hd",
          mode: "master_reframe",
          master: master({ quality: "unknown" }),
          outputPath: "/out.mp4",
        }),
      ),
    ).toBe("delivery_master_quality_insufficient");
  });

  it("仅显式且质量合格、非 failed 主片在 current gate 许可后可规划重构", () => {
    expect(
      errorCode(() =>
        buildDeliveryReframePlan({
          profileId: "delivery-landscape-hd",
          mode: "master_reframe",
          master: master({ gateStatus: "fail" }),
          outputPath: "/out.mp4",
        }),
      ),
    ).toBe("delivery_master_gate_failed");
    expect(
      errorCode(() =>
        buildDeliveryReframePlan({
          profileId: "delivery-landscape-hd",
          mode: "master_reframe",
          master: master(),
          gateAssertion: gateAssertion("pending"),
          outputPath: "/out.mp4",
        }),
      ),
    ).toBe("delivery_reframe_gate_not_current");

    expect(
      buildDeliveryReframePlan({
        profileId: "delivery-landscape-hd",
        mode: "master_reframe",
        master: master(),
        gateAssertion: gateAssertion(),
        outputPath: "/out.mp4",
      }),
    ).toMatchObject({ kind: "master_reframe", strategy: "fit", cropRect: null });
  });

  it("以 crop、fit、pad 生成轮转、焦点、偶数尺寸与 SAR/DAR 明确的参数数组", () => {
    const crop = buildDeliveryReframePlan({
      profileId: "delivery-portrait-hd",
      mode: "master_reframe",
      master: master({ rotation: 90 }),
      strategy: "crop",
      focalKeyframes: [
        { timeSec: 0, x: 0.2, y: 0.3 },
        { timeSec: 20, x: 0.8, y: 0.7 },
      ],
      gateAssertion: gateAssertion(),
      outputPath: "/out/crop.mp4",
    });
    if (crop.kind !== "master_reframe") throw new Error("expected master plan");
    expect(crop.filters).toEqual(
      expect.arrayContaining([
        "transpose=clock",
        expect.stringMatching(/^crop=\d+:\d+:\d+:\d+,scale=1080:1920/),
        "setsar=1",
        "setdar=1080/1920[vout]",
      ]),
    );
    const cropNumbers = crop.filters
      .join(",")
      .match(/crop=(\d+):(\d+):(\d+):(\d+)/)
      ?.slice(1)
      .map(Number);
    expect(cropNumbers).toHaveLength(4);
    expect(cropNumbers?.every((value) => value % 2 === 0)).toBe(true);
    expect(crop.args).toEqual(
      expect.arrayContaining([
        "-noautorotate",
        "/fixtures/master.mov",
        "-map",
        "0:a?",
        "0:s?",
        "-c:a",
        "copy",
        "-c:s",
        "copy",
        "/out/crop.mp4",
      ]),
    );

    const fit = buildDeliveryReframePlan({
      profileId: "delivery-landscape-hd",
      mode: "master_reframe",
      master: master(),
      strategy: "fit",
      focalKeyframes: [
        { timeSec: 0, x: 0, y: 0 },
        { timeSec: 20, x: 1, y: 1 },
      ],
      gateAssertion: gateAssertion(),
      outputPath: "/out/fit.mp4",
    });
    const pad = buildDeliveryReframePlan({
      profileId: "delivery-landscape-hd",
      mode: "master_reframe",
      master: master(),
      strategy: "pad",
      gateAssertion: gateAssertion(),
      outputPath: "/out/pad.mp4",
    });
    if (fit.kind !== "master_reframe" || pad.kind !== "master_reframe") {
      throw new Error("expected master plans");
    }
    expect(fit.filters.join(",")).toContain("force_original_aspect_ratio=increase");
    expect(fit.filters.join(",")).toContain("iw-ow/2+iw-ow*0");
    expect(pad.filters.join(",")).toContain("force_original_aspect_ratio=decrease");
    expect(pad.filters.join(",")).toContain("pad=1920:1080:(ow-iw)/2:(oh-ih)/2");
    expect(focalPointAt(fit.focalKeyframes, 10)).toEqual({ x: 0.5, y: 0.5 });
  });

  it("native 不调用媒体；master 只经注入的参数数组 runner 执行", async () => {
    const native = buildDeliveryReframePlan({ profileId: "delivery-landscape-hd" });
    const calls: Array<[string, string[]]> = [];
    const runner = async (command: string, args: string[]) => {
      calls.push([command, args]);
      return { stdout: "ok" };
    };
    await expect(executeDeliveryReframe(native, { runCommand: runner })).resolves.toBeNull();
    expect(calls).toEqual([]);

    const reframed = buildDeliveryReframePlan({
      profileId: "delivery-landscape-hd",
      mode: "master_reframe",
      master: master(),
      gateAssertion: gateAssertion(),
      outputPath: "/out/runner.mp4",
    });
    await expect(executeDeliveryReframe(reframed, { runCommand: runner })).resolves.toEqual({
      stdout: "ok",
    });
    expect(calls).toContainEqual(["ffmpeg", ["-version"]]);
    expect(calls).toContainEqual([
      "ffmpeg",
      (reframed as Extract<typeof reframed, { kind: "master_reframe" }>).args,
    ]);
  });

  it("tracks 读模型与页面保持 profiles/native/safeArea 形状，旧项目无质量记录仍可浏览", () => {
    const quality = readProjectDeliveryQuality(dbFixture(), context);
    if (!quality.ok) throw new Error(quality.message);
    expect(quality.value).toMatchObject({
      timelines: [],
      gates: [],
      variants: [],
      profiles: [
        {
          id: "delivery-landscape-hd",
          aspectRatio: "16:9",
          mode: "native_generate",
          safeArea: { left: 0.08, top: 0.08 },
        },
        {
          id: "delivery-portrait-hd",
          aspectRatio: "9:16",
          mode: "native_generate",
          safeArea: { left: 0.08, top: 0.1 },
        },
      ],
    });
    queryState.current = {
      isLoading: false,
      data: { tracks: [], candidates: [], episodes: [], deliveryQuality: quality.value },
      error: null,
    };
    const html = renderToStaticMarkup(React.createElement(DeliveryPage));
    expect(html).toContain('data-testid="delivery-profile-delivery-landscape-hd"');
    expect(html).toContain('data-testid="delivery-profile-delivery-portrait-hd"');
    expect(html).toContain("Native generation (default)");
    expect(html).toContain("Safe area: 8% / 10%");
    expect(html).not.toContain("No deliverable clips yet");
  });
});
