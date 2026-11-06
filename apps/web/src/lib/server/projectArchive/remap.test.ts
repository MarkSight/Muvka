/**
 * 项目包行重映射（D-1112 第 4～5 步）：FK 列、文本词元、JSON 键、媒体引用、在途状态与计费 / 任务引用清空。
 * 纯函数用例，不碰库与文件；行形状取自真实 schema 的 drizzle 属性名。
 */
import { describe, expect, it } from "vitest";
import {
  ARCHIVE_FALLBACK_ID_PREFIX,
  ARCHIVE_TEXT_ID_MIN_LENGTH,
  buildArchiveIdMap,
  createContentRewriter,
  createRemapContext,
  remapJson,
  remapRow,
} from "./remap";

const OLD_PROJECT = "prj_00000000000000000001";
const NEW_PROJECT = "prj_ffffffffffffffffffff";
const OWNER = "usr_target";

function rows(entries: Record<string, Record<string, unknown>[]>) {
  return new Map(Object.entries(entries));
}

function context(options: {
  idMap?: Map<string, string>;
  refMap?: Map<string, string>;
  versionMap?: Map<string, string>;
  globalExists?: (table: string, id: string) => boolean;
}) {
  return createRemapContext({
    projectId: NEW_PROJECT,
    ownerUserId: OWNER,
    idMap: options.idMap ?? new Map(),
    refMap: options.refMap ?? new Map(),
    versionMap: options.versionMap ?? new Map(),
    globalExists: options.globalExists ?? (() => false),
  });
}

describe("buildArchiveIdMap", () => {
  it("include 表每行主键生成新 id，前缀沿用旧主键首个下划线之前的部分", () => {
    const map = buildArchiveIdMap(
      rows({
        assets: [{ id: "ast_aaaaaaaaaaaaaaaaaaaa", projectId: OLD_PROJECT }],
        storyboards: [{ id: "sb_bbbbbbbbbbbbbbbbbbbb", projectId: OLD_PROJECT }],
        novels: [{ id: "legacyid", projectId: OLD_PROJECT }],
      }),
    );
    expect(map.get("ast_aaaaaaaaaaaaaaaaaaaa")).toMatch(/^ast_[0-9a-f]{20}$/);
    expect(map.get("sb_bbbbbbbbbbbbbbbbbbbb")).toMatch(/^sb_[0-9a-f]{20}$/);
    expect(map.get("legacyid")).toMatch(new RegExp(`^${ARCHIVE_FALLBACK_ID_PREFIX}_[0-9a-f]{20}$`));
    expect(map.get("ast_aaaaaaaaaaaaaaaaaaaa")).not.toBe("ast_aaaaaaaaaaaaaaaaaaaa");
  });

  it("会话行预生成 ses 前缀的新 id，钉与决策候选主键不进映射，无主键的表跳过", () => {
    const map = buildArchiveIdMap(
      rows({
        agentSessions: [{ id: "sess_cccccccccccccccccccc" }],
        agentContextPins: [{ id: "pin_dddddddddddddddddddd" }],
        agentDecisionCandidates: [{ id: "dec_eeeeeeeeeeeeeeeeeeee" }],
        mediaCandidateSources: [{ candidateId: "mc_ffffffffffffffffffff" }],
      }),
    );
    expect(map.get("sess_cccccccccccccccccccc")).toMatch(/^ses_[0-9a-f]{20}$/);
    expect(map.has("pin_dddddddddddddddddddd")).toBe(false);
    expect(map.has("dec_eeeeeeeeeeeeeeeeeeee")).toBe(false);
    expect(map.size).toBe(1);
  });

  it("给了项目壳 id 时旧项目 id 映射到壳 id", () => {
    const map = buildArchiveIdMap(rows({ projects: [{ id: OLD_PROJECT }] }), NEW_PROJECT);
    expect(map.get(OLD_PROJECT)).toBe(NEW_PROJECT);
  });
});

describe("createContentRewriter", () => {
  const OLD = "ast_aaaaaaaaaaaaaaaaaaaa";
  const NEW = "ast_nnnnnnnnnnnnnnnnnnnn";
  const idMap = new Map([
    [OLD, NEW],
    ["short_id", "never_used"],
  ]);

  it("替换 @[asset:ID] 与普通词元，保留其余文本", () => {
    const rewrite = createContentRewriter({ idMap, refMap: new Map() });
    expect(rewrite(`画面里有 @[asset:${OLD}] 站在门口，参考 ${OLD}.`)).toBe(
      `画面里有 @[asset:${NEW}] 站在门口，参考 ${NEW}.`,
    );
  });

  it("长度不足 12 的旧 id 不做文本替换", () => {
    expect(ARCHIVE_TEXT_ID_MIN_LENGTH).toBe(12);
    const rewrite = createContentRewriter({ idMap, refMap: new Map() });
    expect(rewrite("say short_id loudly")).toBe("say short_id loudly");
  });

  it("整值等于旧 data ref（含归一前的写法）时替换为新 ref", () => {
    const rewrite = createContentRewriter({
      idMap: new Map(),
      refMap: new Map([["images/a.png", "images/new-a.png"]]),
    });
    expect(rewrite("images/a.png")).toBe("images/new-a.png");
    expect(rewrite("images\\a.png")).toBe("images/new-a.png");
    expect(rewrite("see images/a.png here")).toBe("see images/a.png here");
  });
});

describe("remapJson", () => {
  it("对象键与字符串叶子都改写：as:<id> 键、媒体路径键", () => {
    const OLD = "ast_aaaaaaaaaaaaaaaaaaaa";
    const NEW = "ast_nnnnnnnnnnnnnnnnnnnn";
    const rewrite = createContentRewriter({
      idMap: new Map([[OLD, NEW]]),
      refMap: new Map([["images/a.png", "images/new-a.png"]]),
    });
    const out = remapJson(
      {
        positions: { [`as:${OLD}`]: { x: 1, y: 2 } },
        mediaRatios: { "images/a.png": 1.5 },
        list: [OLD, 3, null, true],
      },
      rewrite,
    );
    expect(out).toEqual({
      positions: { [`as:${NEW}`]: { x: 1, y: 2 } },
      mediaRatios: { "images/new-a.png": 1.5 },
      list: [NEW, 3, null, true],
    });
  });
});

describe("remapRow", () => {
  const OLD_ASSET = "ast_aaaaaaaaaaaaaaaaaaaa";
  const NEW_ASSET = "ast_nnnnnnnnnnnnnnnnnnnn";
  const OLD_EP = "ep_bbbbbbbbbbbbbbbbbbbb";
  const NEW_EP = "ep_mmmmmmmmmmmmmmmmmmmm";

  it("pk / project / FK / 多态 id 数组 / 文本列按角色重写，未声明列走内容重写", () => {
    const ctx = context({
      idMap: new Map([
        [OLD_ASSET, NEW_ASSET],
        [OLD_EP, NEW_EP],
      ]),
    });
    const out = remapRow(
      "scriptEpisodeAssets",
      {
        id: "sea_ccccccccccccccccccc1",
        projectId: OLD_PROJECT,
        scriptEpisodeId: OLD_EP,
        assetId: OLD_ASSET,
      },
      ctx,
    );
    expect(out.projectId).toBe(NEW_PROJECT);
    expect(out.scriptEpisodeId).toBe(NEW_EP);
    expect(out.assetId).toBe(NEW_ASSET);

    const asset = remapRow(
      "assets",
      {
        id: OLD_ASSET,
        projectId: OLD_PROJECT,
        type: "character",
        name: "A",
        prompt: `见 @[asset:${OLD_ASSET}] 与 short`,
        relatedScriptIds: [OLD_EP, "unknown_epXXXXXXXXXXXXXXXX"],
        generationState: "generating",
        voiceBindState: "queued",
        voiceProfileId: null,
      },
      ctx,
    );
    expect(asset.id).toBe(NEW_ASSET);
    expect(asset.prompt).toBe(`见 @[asset:${NEW_ASSET}] 与 short`);
    expect(asset.relatedScriptIds).toEqual([NEW_EP, "unknown_epXXXXXXXXXXXXXXXX"]);
    expect(asset.generationState).toBe("idle");
    expect(asset.voiceBindState).toBe("idle");
    expect(ctx.report.unresolved.map((u) => u.value)).toContain("unknown_epXXXXXXXXXXXXXXXX");
  });

  it("owner_user 换成目标用户；projects 行的回收站与回收类别回到列默认值", () => {
    const out = remapRow(
      "projects",
      {
        id: OLD_PROJECT,
        userId: "archive",
        directorStyleId: null,
        narratorVoiceProfileId: null,
        deletedAt: 123,
        purgeMediaKinds: ["image"],
        importState: "ready",
      },
      context({ idMap: new Map([[OLD_PROJECT, NEW_PROJECT]]) }),
    );
    expect(out.userId).toBe(OWNER);
    expect(out.id).toBe(NEW_PROJECT);
    expect(out.deletedAt).toBe(0);
    expect(out.purgeMediaKinds).toEqual([]);
  });

  it("refGlobal：映射内重写，目标库存在则保留，否则置空并报告", () => {
    const base = {
      id: "nv_1",
      projectId: OLD_PROJECT,
      sourcePath: "x/y.txt",
      styleId: "style_global",
      status: "ready",
    };
    const kept = context({
      globalExists: (table, id) => table === "directorStyles" && id === "style_global",
    });
    expect(remapRow("novels", base, kept).styleId).toBe("style_global");
    expect(kept.report.clearedGlobals).toHaveLength(0);

    const dropped = context({});
    const out = remapRow("novels", base, dropped);
    expect(out.styleId).toBeNull();
    expect(out.sourcePath).toBeNull();
    expect(dropped.report.clearedGlobals).toHaveLength(1);

    const mapped = context({ idMap: new Map([["style_global", "style_new"]]) });
    expect(remapRow("novels", base, mapped).styleId).toBe("style_new");
  });

  it("mediaRef（含 list）经 refMap 改写，远端 URL 原样保留，本地缺失项保留并报告", () => {
    const ctx = context({
      refMap: new Map([
        ["images/a.png", "images/new-a.png"],
        ["images/b.png", "images/new-b.png"],
      ]),
    });
    const out = remapRow(
      "imageFlows",
      {
        id: "if_1",
        projectId: OLD_PROJECT,
        referenceImagePaths: ["images/a.png", "https://cdn.example/x.png", "images/lost.png"],
        resultImagePath: "images/b.png",
        state: "succeeded",
        targetId: null,
      },
      ctx,
    );
    expect(out.referenceImagePaths).toEqual([
      "images/new-a.png",
      "https://cdn.example/x.png",
      "images/lost.png",
    ]);
    expect(out.resultImagePath).toBe("images/new-b.png");
    expect(ctx.report.unresolved.map((u) => u.value)).toEqual(["images/lost.png"]);
  });

  it("media_version 经 versionMap，缺失置空并报告", () => {
    const ctx = context({ versionMap: new Map([["mv_old", "mv_new"]]) });
    const ok = remapRow(
      "voiceProfiles",
      {
        id: "vp_1",
        projectId: OLD_PROJECT,
        state: "ready",
        anchorMediaVersionId: "mv_old",
        sourceVoiceId: null,
      },
      ctx,
    );
    expect(ok.anchorMediaVersionId).toBe("mv_new");
    const miss = remapRow(
      "voiceProfiles",
      {
        id: "vp_2",
        projectId: OLD_PROJECT,
        state: "ready",
        anchorMediaVersionId: "mv_gone",
        sourceVoiceId: null,
      },
      ctx,
    );
    expect(miss.anchorMediaVersionId).toBeNull();
    expect(ctx.report.missingVersions.map((m) => m.value)).toEqual(["mv_gone"]);
  });

  it("视频候选在途：state→failed 并伴随 recoveryState / errorReason，远端与任务、计费引用清空", () => {
    const ctx = context({
      idMap: new Map([["trk_aaaaaaaaaaaaaaaaaaaa", "trk_nnnnnnnnnnnnnnnnnnnn"]]),
    });
    for (const state of ["queued", "generating", "remote_pending", "abandoned_pending"]) {
      const out = remapRow(
        "videoCandidates",
        {
          id: "vc_1",
          trackId: "trk_aaaaaaaaaaaaaaaaaaaa",
          projectId: OLD_PROJECT,
          filePath: null,
          taskId: "task_1",
          remoteProviderId: "prov",
          remoteJobId: "job",
          remoteState: "RUNNING",
          recoveryState: "pending",
          generationSnapshotRef: null,
          state,
          errorReason: null,
          sourceCandidateId: null,
          sourceTrackId: null,
          billingReference: "bill_1",
          inputFingerprint: "fp",
        },
        ctx,
      );
      expect(out.state).toBe("failed");
      expect(out.errorReason).toBe("archive_inflight_not_copied");
      expect(out.recoveryState).toBe("ignored");
      expect(out.remoteJobId).toBeNull();
      expect(out.remoteProviderId).toBeNull();
      expect(out.remoteState).toBeNull();
      expect(out.taskId).toBeNull();
      expect(out.billingReference).toBeNull();
      expect(out.inputFingerprint).toBe("fp");
    }
  });

  it("视频候选非在途时保留状态与恢复态，远端引用仍清空", () => {
    const out = remapRow(
      "videoCandidates",
      {
        id: "vc_2",
        trackId: "t",
        projectId: OLD_PROJECT,
        state: "succeeded",
        recoveryState: "recovered",
        errorReason: null,
        remoteProviderId: "p",
        remoteJobId: "j",
        taskId: null,
        billingReference: null,
      },
      context({}),
    );
    expect(out.state).toBe("succeeded");
    expect(out.recoveryState).toBe("recovered");
    expect(out.errorReason).toBeNull();
    expect(out.remoteProviderId).toBeNull();
  });

  it("媒体候选在途：state→failed 并写 errorReason，且不新增表中不存在的列", () => {
    const out = remapRow(
      "mediaCandidates",
      {
        id: "mc_1",
        projectId: OLD_PROJECT,
        scopeId: null,
        targetId: "x",
        filePath: null,
        state: "generating",
        generationSnapshotRef: null,
        mediaKind: "image",
      },
      context({}),
    );
    expect(out.state).toBe("failed");
    expect(out.errorReason).toBe("archive_inflight_not_copied");
    expect("recoveryState" in out).toBe(false);
    expect("remoteJobId" in out).toBe(false);
  });

  it("交付时间线 queued / running → cancelled，任务引用清空", () => {
    const out = remapRow(
      "deliveryTimelines",
      {
        id: "dt_1",
        projectId: OLD_PROJECT,
        status: "running",
        taskId: "task_9",
        outputCandidateId: null,
      },
      context({}),
    );
    expect(out.status).toBe("cancelled");
    expect(out.taskId).toBeNull();
  });

  it("不属于 include 的表拒绝重映射", () => {
    expect(() => remapRow("agentSessions", { id: "s" }, context({}))).toThrow(/not_include/);
    expect(() => remapRow("tasks", { id: "t" }, context({}))).toThrow(/not_include/);
  });
});
