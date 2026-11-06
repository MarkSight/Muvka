/**
 * 项目包清单与容器常量（D-1109）。
 *
 * 数据通道：导出端 `exportArchive.ts` 构造清单 → 写成包内第一条 `manifest.json`；导入端先读它、
 * 用本模块的 schema 校验，再决定是否继续（`formatVersion` 与 `schema` 判定在导入节点）。
 * 版本语义：`formatVersion` 只描述容器布局（条目命名、清单字段）；行数据结构由 `schema.journalIdx`
 * （导出端迁移日志最新条目）唯一决定，旧包升级靠对 `project.db` 再跑迁移，不写按版本分支的运行期代码。
 * 单位：字节数一律 bytes，时间一律 epoch ms，时长一律 ms。
 */
import { z } from "zod";

/** 容器格式标识。 */
export const PROJECT_ARCHIVE_FORMAT = "muvka-project-archive";

/** 容器格式版本；导入端只接受这个值。 */
export const PROJECT_ARCHIVE_FORMAT_VERSION = 1;

/** 包内固定条目名。 */
export const PROJECT_ARCHIVE_MANIFEST_ENTRY = "manifest.json";
export const PROJECT_ARCHIVE_DB_ENTRY = "project.db";

/** 导出上限：全部条目字节之和，单位 bytes（8 GiB；自评：覆盖 20 集、每集数百镜头的视频项目）。 */
export const PROJECT_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024 * 1024;

/** 导出上限：条目数（含清单与切片库；自评同上）。 */
export const PROJECT_ARCHIVE_MAX_ENTRIES = 20_000;

/** 清单里一个媒体条目：同一份字节只出现一次，可能被多个 data ref / 版本引用。 */
export const ArchiveMediaEntrySchema = z
  .object({
    entry: z.string().min(1),
    byteLength: z.number().int().nonnegative(),
    mediaKind: z.enum(["image", "video", "audio"]),
    mediaType: z.string().min(1),
    /** 导出端 data ref（归一后）。 */
    refs: z.array(z.string()),
    /** 导出端媒体版本 id。 */
    versionIds: z.array(z.string()),
    meta: z
      .object({
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        durationMs: z.number().int().optional(),
        fps: z.number().optional(),
        audioCodec: z.string().optional(),
        audioSampleRateHz: z.number().int().optional(),
        audioChannels: z.number().int().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 项目包清单；未知字段一律拒绝。 */
export const ProjectArchiveManifestSchema = z
  .object({
    format: z.literal(PROJECT_ARCHIVE_FORMAT),
    formatVersion: z.literal(PROJECT_ARCHIVE_FORMAT_VERSION),
    schema: z
      .object({ journalIdx: z.number().int().nonnegative(), journalTag: z.string() })
      .strict(),
    appVersion: z.string(),
    exportedAt: z.number().int().nonnegative(),
    project: z.object({ name: z.string(), sourceProjectId: z.string() }).strict(),
    tableCounts: z.record(z.string(), z.number().int().nonnegative()),
    media: z.array(ArchiveMediaEntrySchema),
    scopeMembers: z.array(
      z.object({ versionId: z.string(), sourceKind: z.string(), sourceId: z.string() }).strict(),
    ),
    /** 会话归档块：`ref` 是导出端的旧引用，供复制契约按旧引用取包内条目。 */
    chunks: z.array(z.object({ entry: z.string(), ref: z.string() }).strict()),
    activeSessionId: z.string().nullable(),
    /** 导出时文件已不存在的引用。 */
    missingMedia: z.array(z.string()),
  })
  .strict();

/** 项目包清单类型。 */
export type ProjectArchiveManifest = z.infer<typeof ProjectArchiveManifestSchema>;
