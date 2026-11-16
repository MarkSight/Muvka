import { join } from "node:path";
import {
  type MuvkaDb,
  assets,
  createDb,
  derivedAssets,
  episodeCharacterBindings,
  mediaAssetVersions,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import type { PopulatedStoryboardBlocking } from "@muvka/shared";

/**
 * Stable two-episode novel fixture used by the visual-continuity contract.
 *
 * This is deliberately richer than the existing continuity integration
 * fixture: every shot binds a scene plus visible characters and props, one
 * character has an episode costume override, and the second episode changes
 * the same location from day to night. No fixture value depends on time,
 * randomness, the network, or the user's Data Root.
 */
export const VISUAL_CONTINUITY_FIXTURE = {
  projectId: "prj_visual_novel",
  episodeIds: ["ep_visual_1", "ep_visual_2"] as const,
  characterIds: ["char_lin", "char_qiao"] as const,
  sceneIds: ["scene_station_day", "scene_station_night"] as const,
  propIds: ["prop_brass_key", "prop_red_lantern"] as const,
  derivedCostumeId: "drv_lin_raincoat",
  storyboardIds: [
    "shot_ep1_01",
    "shot_ep1_02",
    "shot_ep1_03",
    "shot_ep2_01",
    "shot_ep2_02",
    "shot_ep2_03",
  ] as const,
  trackId: "track_ep1_visual",
  images: {
    lin: "https://assets.test/lin.png",
    linRaincoat: "https://assets.test/lin-raincoat.png",
    qiao: "https://assets.test/qiao.png",
    stationDay: "https://assets.test/station-day.png",
    stationNight: "https://assets.test/station-night.png",
    brassKey: "https://assets.test/brass-key.png",
    redLantern: "https://assets.test/red-lantern.png",
    shotEp1_01: "https://assets.test/shot-ep1-01.png",
  },
} as const;

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

const visualSpec = {
  character: {
    version: 1,
    kind: "character",
    canonicalName: "林砚",
    aliases: ["阿砚", "Lin Yan"],
    lockedFields: ["face", "signatureMarks"],
    immutableTraits: ["右眼下泪痣", "窄脸"],
    face: "窄脸、右眼下泪痣",
    signatureMarks: ["银色耳骨夹"],
  },
  sceneDay: {
    version: 1,
    kind: "scene",
    canonicalName: "旧火车站·白昼",
    aliases: ["旧站台"],
    lockedFields: ["topology", "anchors"],
    topology: "单侧站台，铁轨位于画面北侧",
    anchors: ["东侧挂钟", "西侧检票口"],
    defaultTimeOfDay: "day",
    defaultWeather: "overcast",
  },
  prop: {
    version: 1,
    kind: "prop",
    canonicalName: "黄铜钥匙",
    aliases: ["站长钥匙"],
    lockedFields: ["geometry", "scale"],
    geometry: "长柄黄铜钥匙，圆形齿环",
    scale: "手掌长度",
  },
} as const;

export interface VisualContinuityNovelFixtureOptions {
  /**
   * Register the immutable `media_asset_versions` rows that carry each fixture
   * image's content hash. The continuity resolver only trusts a material whose
   * body has exactly one stored hash, so without these rows every asset image
   * resolves `reference_unavailable` ("required continuity image has no
   * immutable hash") and the canonical manifest path never compiles.
   *
   * Defaults to `false` because existing tests deliberately assert that
   * unresolved path on a fixture with no immutable hashes.
   */
  withMediaHashes?: boolean;
}

/**
 * Insert deterministic content-hash rows for every fixture image: no wall
 * clock, no randomness, no Data Root. Hashes follow declaration order, so
 * `scene_station_day` is `sha256-3` — the value the fixture's other readers
 * already assume.
 */
export function registerVisualContinuityFixtureMedia(db: MuvkaDb): void {
  db.insert(mediaAssetVersions)
    .values(
      Object.values(VISUAL_CONTINUITY_FIXTURE.images).map((dataRef, index) => ({
        id: `mav_visual_${index}`,
        ownerUserId: "usr_visual",
        dataRef,
        sha256: `sha256-${index}`,
        byteLength: 100 + index,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })),
    )
    .run();
}

export function createVisualContinuityNovelFixture(
  options: VisualContinuityNovelFixtureOptions = {},
): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);

  db.insert(users)
    .values({ id: "usr_visual", name: "Fixture", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: VISUAL_CONTINUITY_FIXTURE.projectId,
      userId: "usr_visual",
      name: "两集小说视觉一致性",
      projectType: "comic_drama",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values([
      {
        id: "ep_visual_1",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        episode: 1,
        name: "第一集：白昼旧站",
        content: "阿砚穿黄色雨衣，与乔在旧站台寻找黄铜钥匙。",
        continuityPolicy: "manual",
        continuityEnforcement: "warn",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ep_visual_2",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        episode: 2,
        name: "第二集：夜归旧站",
        content: "林砚与乔夜晚返回同一站台，乔提着红灯笼。",
        continuityPolicy: "manual",
        continuityEnforcement: "warn",
        createdAt: 2,
        updatedAt: 2,
      },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "char_lin",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "character",
        name: "林砚",
        description: "右眼下有泪痣的青年",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.lin,
        sheetConfirmedImagePath: VISUAL_CONTINUITY_FIXTURE.images.lin,
        structured: { visualSpec: visualSpec.character },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "char_qiao",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "character",
        name: "乔",
        description: "短发少女",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.qiao,
        sheetConfirmedImagePath: VISUAL_CONTINUITY_FIXTURE.images.qiao,
        structured: {
          visualSpec: {
            version: 1,
            kind: "character",
            canonicalName: "乔",
            aliases: ["小乔"],
            lockedFields: ["silhouette"],
            silhouette: "短发、瘦小身形",
          },
        },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "scene_station_day",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "scene",
        name: "旧火车站·白昼",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.stationDay,
        structured: { visualSpec: visualSpec.sceneDay },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "scene_station_night",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "scene",
        name: "旧火车站·夜晚",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.stationNight,
        structured: {
          visualSpec: {
            ...visualSpec.sceneDay,
            canonicalName: "旧火车站·夜晚",
            aliases: ["夜间旧站台"],
            defaultTimeOfDay: "night",
          },
        },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "prop_brass_key",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "prop",
        name: "黄铜钥匙",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.brassKey,
        structured: { visualSpec: visualSpec.prop },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "prop_red_lantern",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        type: "prop",
        name: "红灯笼",
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.redLantern,
        structured: {
          visualSpec: {
            version: 1,
            kind: "prop",
            canonicalName: "红灯笼",
            aliases: [],
            lockedFields: ["palette", "geometry"],
            geometry: "六角纸灯笼",
            palette: ["深红", "暖黄"],
            scale: "前臂长度",
          },
        },
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(derivedAssets)
    .values({
      id: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      baseAssetId: "char_lin",
      kind: "costume",
      name: "林砚·黄色雨衣",
      generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat,
      generationState: "succeeded",
      usageScenario: "第一集雨天站台",
      createdAt: 1,
    })
    .run();
  db.insert(episodeCharacterBindings)
    .values([
      {
        id: "bind_ep1_lin",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        scriptEpisodeId: "ep_visual_1",
        characterAssetId: "char_lin",
        boundAssetKind: "derived_asset",
        boundAssetId: VISUAL_CONTINUITY_FIXTURE.derivedCostumeId,
      },
      {
        id: "bind_ep1_qiao",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        scriptEpisodeId: "ep_visual_1",
        characterAssetId: "char_qiao",
        boundAssetKind: "asset",
        boundAssetId: "char_qiao",
      },
    ])
    .run();

  const shotRows = VISUAL_CONTINUITY_FIXTURE.storyboardIds.map((id, index) => {
    const episodeOne = index < 3;
    const shotInEpisode = index % 3;
    const predecessorStoryboardId =
      shotInEpisode === 0 ? null : VISUAL_CONTINUITY_FIXTURE.storyboardIds[index - 1];
    const linCostumeId = episodeOne && shotInEpisode === 0 ? "drv_lin_raincoat" : null;
    const weather = episodeOne ? (shotInEpisode === 2 ? "clear" : "rain") : "clear";
    return {
      id,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      scriptEpisodeId: episodeOne ? "ep_visual_1" : "ep_visual_2",
      episode: episodeOne ? 1 : 2,
      sceneNo: episodeOne ? 1 : 2,
      order: index % 3,
      visualPrompt: episodeOne ? "旧站台上寻找钥匙" : "夜间旧站台提灯返回",
      videoDesc: {
        visual: episodeOne ? "白昼旧站台" : "夜晚旧站台",
        scene: episodeOne ? "旧火车站·白昼" : "旧火车站·夜晚",
        continuityState: {
          version: 1,
          timeOfDay: episodeOne ? "day" : "night",
          weather,
          characters: [
            {
              characterAssetId: "char_lin",
              costume: {
                assetId: linCostumeId,
                description: linCostumeId ? "黄色雨衣" : "深蓝常服",
              },
              injury: "",
              heldPropAssetIds: episodeOne ? ["prop_brass_key"] : [],
            },
            {
              characterAssetId: "char_qiao",
              costume: { assetId: null, description: "灰色短外套" },
              injury: "",
              heldPropAssetIds: episodeOne ? [] : ["prop_red_lantern"],
            },
          ],
          predecessorStoryboardId,
          allowedChanges:
            episodeOne && shotInEpisode === 1
              ? [
                  {
                    field: "characters.char_lin.costume",
                    reason: "林砚进入候车室后脱下湿透的黄色雨衣。",
                  },
                ]
              : [],
        },
      },
      // 显式标注：map 回调里 `version: 1` 之类字面量会被放宽成 number，与 schema 输出类型不符。
      blocking: {
        version: 1,
        stage: { widthM: 12, depthM: 8 },
        actors: [
          {
            id: `${id}-lin`,
            assetId: "char_lin",
            label: "林砚",
            x: 3,
            y: 4,
            facingDeg: 90,
          },
          {
            id: `${id}-qiao`,
            assetId: "char_qiao",
            label: "乔",
            x: 7,
            y: 4,
            facingDeg: 270,
          },
        ],
        camera: {
          x: 6,
          y: 0,
          heightM: 1.6,
          facingDeg: 0,
          shotSize: "medium",
          endPose: null,
        },
      } satisfies PopulatedStoryboardBlocking,
      imagePath: index === 0 ? VISUAL_CONTINUITY_FIXTURE.images.shotEp1_01 : null,
      createdAt: index + 1,
      updatedAt: index + 1,
    };
  });
  db.insert(storyboards).values(shotRows).run();

  const joins = VISUAL_CONTINUITY_FIXTURE.storyboardIds.flatMap((storyboardId, shotIndex) => {
    const episodeOne = shotIndex < 3;
    const sceneId = episodeOne ? "scene_station_day" : "scene_station_night";
    const propId = episodeOne ? "prop_brass_key" : "prop_red_lantern";
    return [
      {
        id: `sba_${storyboardId}_scene`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId,
        assetId: sceneId,
        assetKind: "asset",
        order: 0,
      },
      {
        id: `sba_${storyboardId}_lin`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId,
        assetId: "char_lin",
        assetKind: "asset",
        order: 1,
      },
      {
        id: `sba_${storyboardId}_qiao`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId,
        assetId: "char_qiao",
        assetKind: "asset",
        order: 2,
      },
      {
        id: `sba_${storyboardId}_prop`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId,
        assetId: propId,
        assetKind: "asset",
        order: 3,
      },
    ];
  });
  db.insert(storyboardAssets).values(joins).run();

  db.insert(videoTracks)
    .values({
      id: VISUAL_CONTINUITY_FIXTURE.trackId,
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      scriptEpisodeId: "ep_visual_1",
      order: 0,
      prompt: "林砚与乔在旧站台寻找黄铜钥匙",
      durationSec: 6,
      model: "MiniMax-H3",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values(
      VISUAL_CONTINUITY_FIXTURE.storyboardIds.slice(0, 3).map((storyboardId, order) => ({
        id: `vts_${order}`,
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        videoTrackId: VISUAL_CONTINUITY_FIXTURE.trackId,
        storyboardId,
        order,
      })),
    )
    .run();
  db.insert(videoTrackReferences)
    .values({
      id: "vtr_ep1_first",
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      videoTrackId: VISUAL_CONTINUITY_FIXTURE.trackId,
      sourceKind: "storyboard_image",
      sourceId: "shot_ep1_01",
      role: "first_frame",
      order: 0,
    })
    .run();

  if (options.withMediaHashes) registerVisualContinuityFixtureMedia(db);

  return db;
}
