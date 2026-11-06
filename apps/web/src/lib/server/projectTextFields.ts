/**
 * 项目内术语替换的字段登记表：唯一定义「哪些字段可以被替换、由哪个命令写回」。
 *
 * 替换命令与搜索读模型都只认这张表；新增可替换字段必须先在这里登记，否则不会被扫描也不会被写。
 * 写回一律委托既有领域命令（版本、快照、状态重置等语义由命令自己负责），本模块不写任何表。
 * 登记的命令必须能在外层事务内调用——替换批次在一个外层事务里逐对象写入，任一失败整体回滚
 * （见 `TEXT_FIELD_COMMANDS` 的 `satisfies` 约束，签名只收 `MuvkaDb` 会在类型检查时失败）。
 */

import type { DbTransaction, MuvkaDb } from "@muvka/db";
import { updateAsset, updateDerivedAsset } from "./dataObjects/assetCommands";
import {
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./dataObjects/documentCommands";
import {
  patchChapterEvent,
  updateChapter,
  updateNovel,
  upsertCharacterBio,
  upsertEpisodeOutline,
  upsertNovelMemory,
  upsertStoryBible,
  upsertWorldbuilding,
} from "./dataObjects/narrativeCommands";
import { editStoryboard } from "./dataObjects/storyboardCommands";
import { updateTrack } from "./dataObjects/trackCommands";

/** 界面分组；与搜索结果的分组筛选一一对应。 */
export type TextFieldGroup =
  | "novel"
  | "chapters"
  | "chapter_events"
  | "story_bible"
  | "characters"
  | "worldbuilding"
  | "episode_outlines"
  | "scripts"
  | "production_docs"
  | "assets"
  | "storyboards"
  | "video_tracks";

/** 外层事务内可调用的命令：第一个参数必须同时接受根连接与事务。 */
type OuterTxCommand = (db: MuvkaDb | DbTransaction, ...rest: never[]) => unknown;

/**
 * 登记表里出现过的全部写入命令。`satisfies` 让「只收 MuvkaDb」的命令在类型检查时报错，
 * 而不是等到运行期在事务里才发现。
 */
export const TEXT_FIELD_COMMANDS = {
  updateNovel,
  updateChapter,
  patchChapterEvent,
  upsertStoryBible,
  upsertNovelMemory,
  upsertCharacterBio,
  upsertWorldbuilding,
  upsertEpisodeOutline,
  saveScriptWorkspace,
  saveScriptEpisode,
  saveEpisodeWorkspace,
  updateAsset,
  updateDerivedAsset,
  editStoryboard,
  updateTrack,
} satisfies Record<string, OuterTxCommand>;

export type TextFieldCommandName = keyof typeof TEXT_FIELD_COMMANDS;

export interface TextFieldSpec {
  group: TextFieldGroup;
  objectKind: string;
  /**
   * 字段标识：普通字段写字段名；`[i]` 表示数组元素；`.` 表示 JSON 内的子路径；
   * `structured.*` 表示 `structured` 内全部字符串叶子（对象键不替换）。
   */
  fields: readonly string[];
  command: TextFieldCommandName;
  /** 只有这些 `kind` 的行可替换（文档类工作区按 kind 区分）。 */
  kinds?: readonly string[];
  /** 写入命令要求 `expectedVersion`（文档类）。 */
  expectedVersion?: boolean;
  /** 命令按整行写入而不是按补丁（角色、世界观、分集大纲）。 */
  wholeRow?: boolean;
}

export const REPLACEABLE_TEXT_FIELDS: readonly TextFieldSpec[] = [
  { group: "novel", objectKind: "novel", fields: ["title", "idea"], command: "updateNovel" },
  {
    group: "chapters",
    objectKind: "chapter",
    // 改 `content` 时同时重算 `wordCount`
    fields: ["title", "content"],
    command: "updateChapter",
  },
  {
    group: "chapter_events",
    objectKind: "chapter_event",
    fields: ["coreEvent", "notes", "sourceQuote", "characters[i]"],
    command: "patchChapterEvent",
  },
  {
    group: "story_bible",
    objectKind: "story_bible",
    fields: ["content", "structured.*"],
    command: "upsertStoryBible",
  },
  {
    group: "story_bible",
    objectKind: "novel_memory",
    fields: ["rollingSynopsis", "tail", "keyFacts[i]"],
    command: "upsertNovelMemory",
  },
  {
    group: "characters",
    objectKind: "character_bio",
    fields: ["name", "identity", "personality", "appearance", "arc", "speechStyle", "bio"],
    command: "upsertCharacterBio",
    wholeRow: true,
  },
  {
    group: "worldbuilding",
    objectKind: "worldbuilding",
    fields: ["title", "content"],
    command: "upsertWorldbuilding",
    wholeRow: true,
  },
  {
    group: "episode_outlines",
    objectKind: "episode_outline",
    fields: ["title", "summary", "hook"],
    command: "upsertEpisodeOutline",
    wholeRow: true,
  },
  {
    group: "scripts",
    objectKind: "script_workspace",
    fields: ["content"],
    command: "saveScriptWorkspace",
    kinds: ["skeleton", "strategy"],
    expectedVersion: true,
  },
  {
    group: "scripts",
    objectKind: "script_episode",
    fields: ["name", "content"],
    command: "saveScriptEpisode",
    expectedVersion: true,
  },
  {
    group: "production_docs",
    objectKind: "episode_workspace",
    fields: ["content"],
    command: "saveEpisodeWorkspace",
    kinds: ["shooting_plan", "asset_list"],
    expectedVersion: true,
  },
  {
    group: "assets",
    objectKind: "asset",
    fields: ["name", "description", "prompt"],
    command: "updateAsset",
  },
  {
    group: "assets",
    objectKind: "derived_asset",
    fields: ["name", "prompt", "usageScenario"],
    command: "updateDerivedAsset",
  },
  {
    group: "storyboards",
    objectKind: "storyboard",
    fields: [
      "visualPrompt",
      "subtitle",
      "videoDesc.visual",
      "videoDesc.scene",
      "videoDesc.characterAction",
      "videoDesc.emotion",
      "videoDesc.dialogue[i].speaker",
      "videoDesc.dialogue[i].line",
    ],
    // `dialogue` 整组提交：编辑补丁不支持改数组中的单个元素
    command: "editStoryboard",
  },
  { group: "video_tracks", objectKind: "video_track", fields: ["prompt"], command: "updateTrack" },
];

/** v1 不替换、只扫描：命中时给警告而不是静默跳过。 */
export interface ReadOnlyTextField {
  objectKind: string;
  /** 具体字段或工作区 kind；省略（`*`）表示整个对象。 */
  field?: string;
  reason: string;
}

export const READ_ONLY_TEXT_FIELDS: readonly ReadOnlyTextField[] = [
  {
    objectKind: "script_workspace",
    field: "clip_plan",
    reason: "投影自结构化行，由分镜与视频轨两组承担",
  },
  {
    objectKind: "episode_workspace",
    field: "storyboard_table",
    reason: "投影自分镜行，行本身在分镜组",
  },
  {
    objectKind: "episode_workspace",
    field: "storyboard_panel",
    reason: "投影自分镜行，行本身在分镜组",
  },
  {
    objectKind: "episode_workspace",
    field: "video_tracks",
    reason: "投影自视频轨行，行本身在视频轨组",
  },
  { objectKind: "script_workspace", field: "structured", reason: "文档结构化数据不做文本替换" },
  { objectKind: "script_episode", field: "structured", reason: "文档结构化数据不做文本替换" },
  { objectKind: "episode_workspace", field: "structured", reason: "文档结构化数据不做文本替换" },
  { objectKind: "storyboard", field: "blocking", reason: "站位布局是结构化数据" },
  { objectKind: "storyboard", field: "videoDesc.lighting", reason: "编辑补丁不支持该字段" },
  { objectKind: "storyboard", field: "videoDesc.cameraPosition", reason: "编辑补丁不支持该字段" },
  { objectKind: "storyboard", field: "videoDesc.axisNote", reason: "编辑补丁不支持该字段" },
  { objectKind: "chapter_event", field: "chapter_title", reason: "章节标题快照，随章节标题变化" },
  { objectKind: "creative_memory", reason: "只有新建与删除命令" },
  { objectKind: "review_annotation", reason: "审阅批注不属于项目文本" },
  { objectKind: "promo_batch", reason: "宣发批次不属于项目文本" },
  { objectKind: "image_flow", reason: "没有写入命令" },
  { objectKind: "production_workspace", reason: "旧版制作工作区，已被单集工作区取代" },
];
