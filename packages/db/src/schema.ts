/**
 * 全部业务表的 drizzle 声明，结构真相的唯一来源。
 *
 * `projectId` 规则：
 *   1. 项目级业务表都带 `projectId`（notNull）；隔离靠服务端查询 helper（`requireProject`）保证，
 *      库层没有行级安全；
 *   2. 跨项目复用的媒体版本按 `ownerUserId` 归属、创建台按 `scopeId` 归属，这些表里的
 *      `projectId` 只是派生兼容投影（见各列 `Legacy:` 说明），不得当成第二种真相；
 *   3. 全局表不带 `projectId`（`users`、`settings`、`skill_registry`、`scenario_configs` 等）；
 *      `model_bindings`、`director_styles`、`usage_records` 的 `projectId` 可空，NULL 表示
 *      全局或未绑定项目的行；
 *   4. 时间列一律 epoch ms；时长、尺寸、金额列的单位写在各列注释里。
 *
 * 迁移冻结规则：
 *   - `packages/db/drizzle/**` 是生成物且已冻结：零注释、不手改；新增表/列必须用
 *     `drizzle-kit generate` 产出新迁移，不改已发布迁移的 SQL；
 *   - 老库靠 `migrate.ts` / `migrations.ts` 的兼容钩子收敛；本文件与那些 `ensure*Schema`
 *     是同一契约，改一处必须同时改另一处；
 *   - 已登记为冻结契约的表（如 A-04 的 `production_*`）要回设计再改。
 *
 * 索引注释写该索引服务的查询路径；JSON 列以 text + drizzle json 模式存储。
 */
import type {
  ContinuityAck,
  ContinuityEnforcement,
  ContinuityPolicy,
  CreativeObjectCapability,
  ScenarioCapabilityBinding,
  ScenarioObjectGraph,
  ScenarioParameter,
  ScenarioReviewGate,
  ScenarioStageGraph,
  SoundLicense,
  SoundModelInfo,
  StoryboardBlocking,
  VoiceProfileConsent,
  VoiceProfileQa,
} from "@muvka/shared";
import { DEFAULT_RESOLUTION, DEFAULT_VIDEO_RATIO } from "@muvka/shared/projectOptions";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// ── 账号与项目 ──────────────────────────────────────────────────────────────────

/**
 * 本地账号：登录名 + 口令哈希 + 角色。
 *
 * 角色只分 admin / user；订阅等级是另一张表（`account_plans`）的事，不混在这里。
 */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  /** 登录名，全局唯一。 */
  name: text("name").notNull().unique(),
  /** 口令哈希；不存明文。会话状态在 `auth_sessions`。 */
  passwordHash: text("password_hash").notNull(),
  /** admin | user；local 版本禁止 admin（见 auth.ts 的发行权限判断）。 */
  role: text("role").notNull().default("user"),
  /** UI 语言：en | zh | ja。 */
  locale: text("locale").notNull().default("en"),
  /** 注册时刻，epoch ms。 */
  createdAt: integer("created_at").notNull(),
});

/**
 * 登录会话：cookie 里的 token 只存哈希。
 *
 * `revokedAt = 0` 表示未撤销；非 0 是撤销时刻（epoch ms），登出与强制失效都靠它。
 */
export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    /** token 的哈希，唯一；明文只出现在浏览器 cookie 里。 */
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** 签发时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
    /** 过期时刻，epoch ms；过期与撤销是两回事，都要查。 */
    expiresAt: integer("expires_at").notNull(),
    /** 0 = 未撤销；非 0 为撤销时刻，epoch ms。 */
    revokedAt: integer("revoked_at").notNull().default(0),
    /** 最近一次请求时刻，epoch ms，用于滑动续期。 */
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [
    // 查询路径：按用户列出/清理自己的会话。
    index("auth_sessions_user_idx").on(t.userId),
    // 查询路径：定期清理已过期会话。
    index("auth_sessions_expiry_idx").on(t.expiresAt),
  ],
);

/**
 * 项目行：场景、画风、分集规模与画幅等创作默认值都在这里。
 *
 * `projectType` 即场景外键（对应 `scenario_configs.id`，默认 comic_drama）；
 * `deletedAt` / `purgeMediaKinds` 承载回收站状态。
 */
export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    name: text("name").notNull(),
    /** 项目简介；brief 类场景把它当源材料（见 _map.md 的场景源材料契约）。 */
    intro: text("intro").notNull().default(""),
    /** 场景 id，默认 comic_drama；所有场景解析以它为准。 */
    projectType: text("project_type").notNull().default("comic_drama"),
    /** 宣发目的：ua_creative 等；老库缺列时由兼容钩子补默认值。 */
    promoPurpose: text("promo_purpose").notNull().default("ua_creative"),
    artStyle: text("art_style").notNull().default(""),
    /** 导演风格行 id；null = 没选，提示词不加风格片段。 */
    directorStyleId: text("director_style_id"),
    genre: text("genre").notNull().default(""),
    /** 项目旁白音色，指向本项目 `voice_profiles.id`；null = 未指定（旁白句合成失败，不回退到任意音色）。 */
    narratorVoiceProfileId: text("narrator_voice_profile_id"),
    /** 计划分集数；只是默认值，实际剧集数看 `script_episodes`。 */
    episodeCount: integer("episode_count").notNull().default(60),
    /** 单集目标时长，单位秒。 */
    episodeDurationSec: integer("episode_duration_sec").notNull().default(90),
    /** 项目画幅，如 9:16；轨级覆盖见 `video_tracks.aspectRatio`。 */
    videoRatio: text("video_ratio").notNull().default(DEFAULT_VIDEO_RATIO),
    /** 项目默认出图档位（如 720p）；轨级覆盖见 `video_tracks.resolution`。 */
    imageQuality: text("image_quality").notNull().default(DEFAULT_RESOLUTION),
    /** 0 = 未删除；非 0 为进回收站的时刻（epoch ms）。 */
    deletedAt: integer("deleted_at").notNull().default(0),
    /** 回收站模式下待清理的媒体类别；恢复项目时清空。 */
    purgeMediaKinds: text("purge_media_kinds", { mode: "json" })
      .$type<Array<"image" | "video" | "audio">>()
      .notNull()
      .default([]),
    /** 项目包导入 / 克隆的写入状态：importing | ready | failed；既有项目与新建项目恒为 ready。 */
    importState: text("import_state").notNull().default("ready"),
    /** 创建时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
    /** 最近更新时刻，epoch ms。 */
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：列出某用户的项目（含回收站过滤）。
  (t) => [index("projects_user_idx").on(t.userId)],
);

// ── 创建台会话与生成血缘 ─────────────────────────────────────────────────────────────

/**
 * 直接创作（首页创建台）的唯一归属边界：private scope 属于一个用户，project scope 镜像一个真实项目。
 *
 * id 不是访问令牌——服务端每条命令仍要按用户/项目授权。
 */
export const creationScopes = sqliteTable(
  "creation_scopes",
  {
    id: text("id").primaryKey(),
    /** private | project；kind 决定 projectId 是否为空。 */
    kind: text("kind").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** project 类型必填、private 类型必为 null（见下方 CHECK）。 */
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** 创建时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：两个部分唯一索引分别约束 private / project 行；末条按用户列出作用域。
  (t) => [
    check("creation_scopes_kind_check", sql`${t.kind} IN ('private','project')`),
    check(
      "creation_scopes_owner_check",
      sql`(${t.kind} = 'private' AND ${t.projectId} IS NULL) OR (${t.kind} = 'project' AND ${t.projectId} IS NOT NULL)`,
    ),
    // 查询路径：一个用户只有一个 private scope（部分唯一索引只约束 private 行）。
    uniqueIndex("creation_scopes_private_user_unique")
      .on(t.ownerUserId)
      .where(sql`${t.kind} = 'private'`),
    uniqueIndex("creation_scopes_project_unique").on(t.projectId).where(sql`${t.kind} = 'project'`),
    // 查询路径：按用户列出其作用域（创建台会话列表的入口过滤）。
    index("creation_scopes_owner_idx").on(t.ownerUserId, t.kind),
  ],
);

/** 创建台会话；与项目 Agent 的 transcript 刻意分开保存。 */
export const creationThreads = sqliteTable(
  "creation_threads",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    /** 会话标题；为空时列表回退到默认文案。 */
    title: text("title").notNull().default(""),
    /** auto | user：标题是自动生成还是用户改过。 */
    titleSource: text("title_source").notNull().default("auto"),
    /** 从哪条会话分叉而来；null = 非分叉会话。父会话删除时置 null，不连坐。 */
    forkedFromThreadId: text("forked_from_thread_id").references(
      (): AnySQLiteColumn => creationThreads.id,
      { onDelete: "set null" },
    ),
    /** 收藏标记，列表可置顶。 */
    favorite: integer("favorite", { mode: "boolean" }).notNull().default(false),
    /** 0 = 未删除；非 0 为删除时刻（epoch ms）。 */
    deletedAt: integer("deleted_at").notNull().default(0),
    /** 最近一次提交时刻，epoch ms；为 0 表示还没提交过，列表排序用它。 */
    lastSubmittedAt: integer("last_submitted_at").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check("creation_threads_title_source_check", sql`${t.titleSource} IN ('auto','user')`),
    // 查询路径：会话列表按 scope 取最近活动（lastSubmittedAt 排序，id 兜底稳定分页）。
    index("creation_threads_scope_activity_idx").on(t.scopeId, t.lastSubmittedAt, t.id),
    // 查询路径：按 scope 过滤回收站里的会话。
    index("creation_threads_scope_deleted_idx").on(t.scopeId, t.deletedAt),
  ],
);

/**
 * 一个 Data Root 媒体载荷的不可变元数据，按用户所有。
 *
 * 引用冻结版本；归档项目只加 membership，不复制字节。
 */
export const mediaAssetVersions = sqliteTable(
  "media_asset_versions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Data Root 相对路径（data ref）；老库可能是绝对路径，读取时归一。 */
    dataRef: text("data_ref").notNull(),
    /** 内容摘要，与 byteLength/mediaType 一起构成去重键。 */
    sha256: text("sha256").notNull(),
    /** 字节数，单位 bytes。 */
    byteLength: integer("byte_length").notNull(),
    /** 媒体类别：image | video | audio。 */
    mediaKind: text("media_kind").notNull(),
    /** MIME 类型，参与去重键。 */
    mediaType: text("media_type").notNull(),
    /**
     * 上传时的原始文件名（2026-09-25 反馈：`@` 引用菜单要显示图片名与缩略图）。
     * 生成产物为 null；去重时保留首次上传的名字。
     */
    displayName: text("display_name"),
    /** 像素宽；null = 未探测或不适用（如纯音频）。 */
    width: integer("width"),
    /** 像素高；null = 未探测或不适用。 */
    height: integer("height"),
    /** 时长，单位 ms；null = 未探测（图片通常为 null）。 */
    durationMs: integer("duration_ms"),
    /** 帧率，单位 fps；null = 未探测。 */
    fps: real("fps"),
    audioCodec: text("audio_codec"),
    /** 采样率，单位 Hz；null = 无音轨或未探测。 */
    audioSampleRateHz: integer("audio_sample_rate_hz"),
    /** 声道数；null = 无音轨或未探测。 */
    audioChannels: integer("audio_channels"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：同一用户的相同内容只登记一个版本（去重键 = owner + 内容指纹）。
    uniqueIndex("media_asset_versions_owner_hash_unique").on(
      t.ownerUserId,
      t.sha256,
      t.byteLength,
      t.mediaType,
    ),
    // 查询路径：用户的媒体库按时间倒序分页（id 兜底稳定分页）。
    index("media_asset_versions_owner_created_idx").on(t.ownerUserId, t.createdAt, t.id),
    // 查询路径：按 data ref 反查版本（校验文件归属、清理孤儿文件）。
    index("media_asset_versions_data_ref_idx").on(t.dataRef),
    check("media_asset_versions_kind_check", sql`${t.mediaKind} IN ('image','video','audio')`),
    check("media_asset_versions_byte_length_check", sql`${t.byteLength} >= 0`),
    check(
      "media_asset_versions_dimensions_check",
      sql`(${t.width} IS NULL OR ${t.width} > 0) AND (${t.height} IS NULL OR ${t.height} > 0)`,
    ),
    check(
      "media_asset_versions_time_check",
      sql`(${t.durationMs} IS NULL OR ${t.durationMs} >= 0) AND (${t.fps} IS NULL OR ${t.fps} > 0)`,
    ),
    check(
      "media_asset_versions_audio_check",
      sql`(${t.audioSampleRateHz} IS NULL OR ${t.audioSampleRateHz} > 0) AND (${t.audioChannels} IS NULL OR ${t.audioChannels} > 0)`,
    ),
  ],
);

/**
 * 媒体版本挂在哪个作用域下可见/可用；复用是关系，不复制字节。
 *
 * 同一版本可以被多个 scope 挂接（跨项目复用）；state 为 removed 时保留 removedAt 作为审计痕迹。
 */
export const mediaAssetMemberships = sqliteTable(
  "media_asset_memberships",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    mediaVersionId: text("media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    /** 挂接来源类别：目前用到 archive（归档挂接）与 archive_lineage（血缘随附），由写入方定义。 */
    sourceKind: text("source_kind").notNull(),
    /** 来源行 id；与 sourceKind 一起标识挂接者（多态，无外键）。 */
    sourceId: text("source_id").notNull(),
    /** active | removed；removed 是软删除，行仍在。 */
    state: text("state").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    /** 移除时刻，epoch ms；active 行必须为 null（见 CHECK）。 */
    removedAt: integer("removed_at"),
  },
  (t) => [
    // 查询路径：一个 scope 对同一版本只挂一次。
    uniqueIndex("media_asset_memberships_scope_version_unique").on(t.scopeId, t.mediaVersionId),
    // 查询路径：媒体库列表按 scope 取 active 行、时间倒序分页。
    index("media_asset_memberships_scope_state_idx").on(t.scopeId, t.state, t.createdAt, t.id),
    // 查询路径：判断某版本是否仍被其他 scope 使用（删版本前的引用检查）。
    index("media_asset_memberships_version_idx").on(t.mediaVersionId, t.state),
    check("media_asset_memberships_state_check", sql`${t.state} IN ('active','removed')`),
    check(
      "media_asset_memberships_removed_check",
      sql`(${t.state} = 'active' AND ${t.removedAt} IS NULL) OR (${t.state} = 'removed' AND ${t.removedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * 首页生成的一次提交（不可变）。归属真相是 `scopeId`；
 * `projectId` 只是派生兼容投影（D-022）。
 */
export const generationRequests = sqliteTable(
  "generation_requests",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => creationThreads.id, { onDelete: "cascade" }),
    /** 前端提交幂等键；同一 thread 内唯一，重试返回原请求。 */
    clientRequestId: text("client_request_id").notNull(),
    /** 模态：image | video。 */
    modality: text("modality").notNull(),
    /** 操作类型：generate | variant | edit | extend | regenerate | remaster_2k | first_last_convert。 */
    operation: text("operation").notNull().default("generate"),
    /** 请求状态：accepted | queued | running | partially_succeeded | succeeded | failed | cancelled。 */
    state: text("state").notNull().default("accepted"),
    promptText: text("prompt_text").notNull().default(""),
    /** 负向提示；null = 没有。 */
    promptNegative: text("prompt_negative"),
    /** 提交时冻结的规范化 GenerationRecipe。 */
    recipe: text("recipe", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** recipe 的稳定指纹；用于判断依赖是否变化。 */
    recipeHash: text("recipe_hash").notNull(),
    /** 冻结的能力目录快照 + 解析轨迹（D-017/D-021）。 */
    capabilitySnapshot: text("capability_snapshot", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    /** 模型解析的 first-hit 轨迹，出问题时用它复盘选了哪个 provider。 */
    resolverTrace: text("resolver_trace", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    /** 变体/重试的来源请求；父请求删除时置 null。 */
    parentRequestId: text("parent_request_id").references(
      (): AnySQLiteColumn => generationRequests.id,
      { onDelete: "set null" },
    ),
    /** 作为输入的候选行 id（variant/extend/regenerate 血缘）；无外键，多态来源。 */
    sourceCandidateId: text("source_candidate_id"),
    /** 执行该请求的 TaskCenter 任务行；入队前为 null。 */
    taskId: text("task_id"),
    /** 提交时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
    /** 状态最近变更时刻，epoch ms。 */
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：前端重试去重（同 thread + clientRequestId 只建一条）。
    uniqueIndex("generation_requests_thread_client_unique").on(t.threadId, t.clientRequestId),
    // 查询路径：按 scope 列生成历史、时间倒序分页。
    index("generation_requests_scope_created_idx").on(t.scopeId, t.createdAt, t.id),
    // 查询路径：会话内按时间列出请求。
    index("generation_requests_thread_created_idx").on(t.threadId, t.createdAt, t.id),
    // 查询路径：由父请求找变体/重试。
    index("generation_requests_parent_idx").on(t.parentRequestId),
    check("generation_requests_modality_check", sql`${t.modality} IN ('image','video')`),
    check(
      "generation_requests_operation_check",
      sql`${t.operation} IN ('generate','variant','edit','extend','regenerate','remaster_2k','first_last_convert')`,
    ),
    check(
      "generation_requests_state_check",
      sql`${t.state} IN ('accepted','queued','running','partially_succeeded','succeeded','failed','cancelled')`,
    ),
  ],
);

/** 冻结的输入引用：引用不可变媒体版本，不引用可覆盖的文件路径。 */
export const generationRequestInputs = sqliteTable(
  "generation_request_inputs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    mediaVersionId: text("media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    /** 输入角色，如 first_frame / last_frame / reference_image。 */
    role: text("role").notNull(),
    /** 同角色内的序号，从 0 起；决定送进 provider 的顺序。 */
    ordinal: integer("ordinal").notNull(),
    /** 展示用标签；null = 不显示。 */
    label: text("label"),
    /** 冻结时的内容指纹；与版本内容比对可发现引用被换。 */
    frozenHash: text("frozen_hash").notNull(),
    /** 版本当时所在 scope；跨项目复用时与请求 scope 不同。 */
    sourceScopeId: text("source_scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "restrict" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：同角色内序号唯一（提交时按此校验输入顺序）。
    uniqueIndex("generation_request_inputs_role_ordinal_unique").on(t.requestId, t.role, t.ordinal),
    // 查询路径：同一版本在同一角色里只登记一次。
    uniqueIndex("generation_request_inputs_version_role_unique").on(
      t.requestId,
      t.mediaVersionId,
      t.role,
    ),
    // 查询路径：删版本前检查是否被请求引用。
    index("generation_request_inputs_version_idx").on(t.mediaVersionId),
    check("generation_request_inputs_ordinal_check", sql`${t.ordinal} >= 0`),
  ],
);

/** 一次 provider 派发或重试；重试只追加行，不覆盖历史。 */
export const generationAttempts = sqliteTable(
  "generation_attempts",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    /** 同一请求内的第几次尝试，从 0 起。 */
    ordinal: integer("ordinal").notNull(),
    /** 尝试状态：created | dispatching | accepted | acceptance_unknown | polling | succeeded | failed | cancelled。 */
    state: text("state").notNull().default("created"),
    providerId: text("provider_id").notNull(),
    /** 生成 profile 条目 id（`productionProfiles`）。 */
    profileId: text("profile_id").notNull(),
    /** profile 的版本号；profile 改版后用它判断历史行按哪版解释。 */
    profileVersion: integer("profile_version").notNull(),
    /** 可安全落库的请求摘要；不含密钥、签名 URL 与完整 prompt。 */
    wireSummary: text("wire_summary", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** 远端任务 id；null = 还没拿到。 */
    remoteJobId: text("remote_job_id"),
    /** 计费幂等引用；null = 未计费。 */
    billingReference: text("billing_reference"),
    /** 可安全落库的错误码/消息；provider 原始响应体不入库。 */
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    /** 行创建时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
    /** 提交给 provider 的时刻，epoch ms；null = 尚未提交。 */
    submittedAt: integer("submitted_at"),
    /** 进入终态的时刻，epoch ms；终态必须有值（见 CHECK）。 */
    completedAt: integer("completed_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：同一请求的尝试序号唯一。
    uniqueIndex("generation_attempts_request_ordinal_unique").on(t.requestId, t.ordinal),
    // 复合目标：让输出行只能挂到本请求的 attempt 上（配合外键，阻止跨请求挂接）。
    uniqueIndex("generation_attempts_id_request_unique").on(t.id, t.requestId),
    // 查询路径：按 provider + 远端 job 反查尝试（远端回调/恢复时定位）。
    uniqueIndex("generation_attempts_remote_job_unique")
      .on(t.providerId, t.remoteJobId)
      .where(sql`${t.remoteJobId} IS NOT NULL`),
    // 查询路径：按计费引用反查尝试（账务对账）。
    uniqueIndex("generation_attempts_billing_unique")
      .on(t.billingReference)
      .where(sql`${t.billingReference} IS NOT NULL`),
    // 查询路径：轮询/取消时按请求取活跃尝试。
    index("generation_attempts_request_state_idx").on(t.requestId, t.state),
    check(
      "generation_attempts_state_check",
      sql`${t.state} IN ('created','dispatching','accepted','acceptance_unknown','polling','succeeded','failed','cancelled')`,
    ),
    check(
      "generation_attempts_terminal_check",
      sql`(${t.state} NOT IN ('succeeded','failed','cancelled') OR ${t.completedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * 一次尝试的某个预期输出槽位。状态机 placeholder→materializing→ready/failed/quarantined/deleted
 * （D-025）；不可变载荷在 `media_asset_versions`。
 */
export const generationRequestOutputs = sqliteTable(
  "generation_request_outputs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    /** 同一尝试内的第几个输出，从 0 起。 */
    ordinal: integer("ordinal").notNull(),
    /** 输出槽状态：placeholder | materializing | ready | failed | quarantined | deleted。 */
    state: text("state").notNull().default("placeholder"),
    /** ready 后指向不可变媒体版本；其他状态为 null（见 CHECK）。 */
    mediaVersionId: text("media_version_id").references(() => mediaAssetVersions.id, {
      onDelete: "restrict",
    }),
    /** 媒体类别：image | video | audio。 */
    mediaKind: text("media_kind").notNull(),
    /** 该输出是否自带音轨（原生音画模型）。 */
    hasNativeAudio: integer("has_native_audio", { mode: "boolean" }).notNull().default(false),
    /** 到达时已超出等待窗口的迟到结果；仍保留，是否采用由上层决定。 */
    lateResult: integer("late_result", { mode: "boolean" }).notNull().default(false),
    /** 用户是否选中该输出作为采用结果。 */
    selected: integer("selected", { mode: "boolean" }).notNull().default(false),
    /** failed/quarantined 时必须给出原因（见 CHECK）。 */
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 载荷就绪时刻，epoch ms；null = 还未就绪。 */
    readyAt: integer("ready_at"),
  },
  (t) => [
    // 复合外键：attempt 必须属于同一 request（跨请求挂接在 DB 层就被拒）。
    foreignKey({
      columns: [t.attemptId, t.requestId],
      foreignColumns: [generationAttempts.id, generationAttempts.requestId],
      name: "generation_request_outputs_attempt_fk",
    }),
    // 查询路径：同一尝试内输出槽位唯一。
    uniqueIndex("generation_request_outputs_attempt_ordinal_unique").on(t.attemptId, t.ordinal),
    // 查询路径：按请求取待处理输出（配额/进度统计）。
    index("generation_request_outputs_request_idx").on(t.requestId, t.state),
    // 查询路径：由版本反查输出行（版本回收前检查）。
    index("generation_request_outputs_version_idx").on(t.mediaVersionId),
    check(
      "generation_request_outputs_state_check",
      sql`${t.state} IN ('placeholder','materializing','ready','failed','quarantined','deleted')`,
    ),
    check(
      "generation_request_outputs_ready_check",
      sql`(${t.state} NOT IN ('ready') OR ${t.mediaVersionId} IS NOT NULL)`,
    ),
    check(
      "generation_request_outputs_failure_check",
      sql`(${t.state} NOT IN ('failed','quarantined') OR ${t.errorReason} IS NOT NULL)`,
    ),
    check(
      "generation_request_outputs_kind_check",
      sql`${t.mediaKind} IN ('image','video','audio')`,
    ),
  ],
);

/** append-only 事件流；SSE 只是投影，恢复时的真相是数据库。 */
export const generationEvents = sqliteTable(
  "generation_events",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    /** 同一请求内自增序号，从 0 起；重放按它排序。 */
    seq: integer("seq").notNull(),
    /** 事件类型名，由生产方定义。 */
    type: text("type").notNull(),
    /** 事件负载 JSON；只放可安全落库的字段。 */
    payload: text("payload", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** 写入时刻，epoch ms。 */
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：保证每请求内 seq 不重复（重放去重的依据）。
    uniqueIndex("generation_events_request_seq_unique").on(t.requestId, t.seq),
    // 查询路径：断线重连后按 seq 增量拉取（时间 + 序号双排序）。
    index("generation_events_request_created_idx").on(t.requestId, t.createdAt, t.seq),
  ],
);

// ── 全局设置 ───────────────────────────────────────────────────────────────────

/** 全局键值设置（`agent_settings` 等整包 JSON 存这里）。 */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  /** 值一律以文本存；结构化内容由读取方按 key 解析。 */
  value: text("value").notNull(),
});

// ── 个人供应商定义 ────────────────────────────────────────────────────────────────

/**
 * 用户自己的 provider 声明（不是凭证）。见
 * docs/designs/2026-09-21-api-connections-design.md D-006：声明与凭证刻意分成两张表——
 * `definition` 是 `ProviderDef` 形状的 JSON，不含任何密钥；API key、base URL 留在
 * `provider_configs` 及其 0600 密钥文件里。
 *
 * 这张表支撑的生命周期规则：
 *  - `id` 由服务端生成、带 `personal_` 前缀，永远不会遮蔽内置 provider id；
 *  - `requestId` 是新建连接表单的重试键，按用户唯一——同 body 重放返回原行，同键异 body 视为冲突；
 *  - `revision` 是乐观锁计数，两个打开的编辑器不能互相静默覆盖。
 */
export const personalProviderDefinitions = sqliteTable(
  "personal_provider_definitions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** `ProviderDef` JSON：名称、传输方式、端点、声明的模型；不含密钥。 */
    definition: text("definition", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 该定义声明的连接类别（四个稳定类别），已去重。 */
    capabilities: text("capabilities", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** 正数乐观锁计数；每次接受写入 +1。 */
    revision: integer("revision").notNull().default(1),
    /** 表单重试键，按用户唯一。 */
    requestId: text("request_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：按提交键去重（新建表单重试）；按用户列出连接。
    uniqueIndex("personal_provider_defs_request_unique").on(t.userId, t.requestId),
    index("personal_provider_defs_user_idx").on(t.userId, t.createdAt),
  ],
);

/**
 * 个人连接的试生成记录：只验连接与模型，不是项目产物。
 *
 * 不登记媒体版本，结果文件落 Data Root 的 `provider-trials/<userId>/`；同用户同连接只保留最近 20 条。
 * `exchanges` 是脱敏后的请求 / 响应交换，整体不超过 64 KiB。
 */
export const providerTrials = sqliteTable(
  "provider_trials",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    providerConfigId: text("provider_config_id").notNull(),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
    /** image | video | tts。 */
    kind: text("kind").notNull(),
    /** queued | running | succeeded | failed | cancelled，是任务五态的镜像，由命令 owner 写。 */
    state: text("state").notNull(),
    taskId: text("task_id"),
    /** 创建时冻结的凭证指纹；worker 执行前核对，变化即拒绝。 */
    credentialFingerprint: text("credential_fingerprint").notNull(),
    /** 实际发送的最小参数摘要，不含凭证。 */
    requestParams: text("request_params", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    exchanges: text("exchanges", { mode: "json" }).notNull().$type<unknown[]>().default([]),
    /** 因条数上限被省略的中间交换数。 */
    omittedExchanges: integer("omitted_exchanges").notNull().default(0),
    /** 结果文件 data ref；null = 无产出。 */
    resultRef: text("result_ref"),
    resultMediaType: text("result_media_type"),
    errorCode: text("error_code"),
    /** 已脱敏且不超过 512 字符。 */
    errorDetail: text("error_detail"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
  },
  // 查询路径：连接卡片按用户 + 连接取最近试生成。
  (t) => [index("provider_trials_owner_idx").on(t.userId, t.providerConfigId, t.createdAt)],
);

// ── 小说、剧本与剧集───────────────────────────────────────────────────────────────

/** 小说：项目的创作源文本；`mode` 区分「从想法生成」与「导入既有文本」。 */
export const novels = sqliteTable(
  "novels",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    title: text("title").notNull(),
    author: text("author").notNull().default(""),
    /** 导入来源的宿主路径；null = 粘贴导入或生成的小说，没有源文件。 */
    sourcePath: text("source_path"),
    /** authored（idea→bible→generate）| import（粘贴既有文本）。 */
    mode: text("mode").notNull().default("import"),
    /** 用户给 authored 小说写的种子想法。 */
    idea: text("idea").notNull().default(""),
    /** 设定阶段选的题材/风格技能 id（`genre-*`/`style-*` 包）。 */
    styleId: text("style_id").notNull().default(""),
    /** 创作选项：{ chapterTargetWords, targetChapters, tone, extra }。 */
    setup: text("setup", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    /** 撰写阶段：draft | bible | outlined | writing | done。 */
    status: text("status").notNull().default("draft"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按项目取小说（一个项目一部）。
  (t) => [index("novels_project_idx").on(t.projectId)],
);

/**
 * 故事圣经（项目/小说 1:1）：生成章节时的设定来源。
 *
 * `structured` 按节 key 存（genre、premise、theme、world、lore、powerSystem、factions[]、
 * characters[]、conflict、mainPlot、characterArcs[]、synopsis、styleNotes）；
 * `state` 走 GenerationState 那套生成状态机。
 */
export const storyBible = sqliteTable(
  "story_bible",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    /** 分节的结构化设定（模型输出的解析结果）。 */
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 渲染好的整篇正文，供展示与下游提示词使用。 */
    content: text("content").notNull().default(""),
    /** 生成状态；产生新内容时 `version` 递增。 */
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 内容版本号，每次重新生成 +1；0 = 从未生成。 */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目取圣经（1:1 唯一）。
  (t) => [uniqueIndex("story_bible_project_unique").on(t.projectId)],
);

/**
 * 连载写作记忆（小说 1:1）：让长篇在不重发全书的前提下保持连贯。
 *
 * `rollingSynopsis` 是压缩后的前情；`keyFacts` 是模型不得违背的设定；`tail` 是最近一章结尾原文，
 * 用于接续语气。
 */
export const novelMemory = sqliteTable(
  "novel_memory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    /** 滚动前情摘要（不是原文章节）。 */
    rollingSynopsis: text("rolling_synopsis").notNull().default(""),
    /** 结构化关键设定（不是自由文本）。 */
    keyFacts: text("key_facts", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 已写入记忆的最后一章序号；-1 = 还没有章节。 */
    lastChapterIndex: integer("last_chapter_index").notNull().default(-1),
    /** 最近一章结尾原文，喂给下一章保持语气连续。 */
    tail: text("tail").notNull().default(""),
    /** 记忆版本号，写入时递增。 */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按小说取记忆（1:1 唯一）。
  (t) => [uniqueIndex("novel_memory_novel_unique").on(t.novelId)],
);

/** 小说章节：正文 + 大纲 + 摘要，外加写作/事件抽取两套独立状态机。 */
export const chapters = sqliteTable(
  "chapters",
  {
    id: text("id").primaryKey(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    projectId: text("project_id").notNull(),
    /** 章节序号，从 1 起。 */
    index: integer("idx").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    /** 正文字数，写入时统计；0 = 未统计或空章。 */
    wordCount: integer("word_count").notNull().default(0),
    /** 本章计划/节拍，是生成的目标（authored 小说用）。 */
    outline: text("outline").notNull().default(""),
    /** 写完后生成的一段摘要，回填 novel_memory。 */
    summary: text("summary").notNull().default(""),
    /** 章节写作状态机（与 eventState 分开）。 */
    writeState: text("write_state").notNull().default("idle"),
    writeError: text("write_error"),
    /** 章节事件抽取状态机。 */
    eventState: text("event_state").notNull().default("idle"),
    eventError: text("event_error"),
  },
  (t) => [
    // 查询路径：同一本小说内章节序号唯一。
    uniqueIndex("chapters_novel_order_unique").on(t.novelId, t.index),
    // 查询路径：按小说顺序读章节列表。
    index("chapters_novel_idx").on(t.novelId),
    // 查询路径：按项目统计/清理章节。
    index("chapters_project_idx").on(t.projectId),
  ],
);

/**
 * 从章节抽取的结构化事件，是改编链路的输入单元。
 *
 * 四个 0–10 评分（`mainPlotRelevance`、`informationDensity`、`emotionalIntensity`、
 * `adaptationValue`）供改编排序；`sourceStart`/`sourceEnd` 是章节正文的字符区间 [start, end)，
 * `sourceQuote` 必须等于该区间原文（`eventSourceAnchor.ts` 校验），三项为空表示未定位到原文。
 */
export const chapterEvents = sqliteTable(
  "chapter_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    chapterId: text("chapter_id")
      .notNull()
      .references(() => chapters.id),
    /** 章节内顺序，从 0 起。 */
    order: integer("ord").notNull(),
    /** 章节标题快照；章节改名后这里保留抽取时的值。 */
    chapterTitle: text("chapter_title").notNull(),
    characters: text("characters", { mode: "json" }).notNull().$type<string[]>().default([]),
    coreEvent: text("core_event").notNull(),
    /** 与主线的关联强度，0–10。 */
    mainPlotRelevance: real("main_plot_relevance").notNull().default(0),
    /** 情节/人物/悬念的信息密度，0–10。 */
    informationDensity: real("information_density").notNull().default(0),
    /** 预计成片时长，单位秒。 */
    estimatedDurationSec: integer("estimated_duration_sec").notNull().default(0),
    /** 情绪强度，0–10。 */
    emotionalIntensity: real("emotional_intensity").notNull().default(0),
    /** 改编价值，0–10（保留/合并/删去的参考）。 */
    adaptationValue: real("adaptation_value").notNull().default(0),
    notes: text("notes").notNull().default(""),
    /** 事件在章节正文中的起始字符偏移；null = 未定位。 */
    sourceStart: integer("source_start"),
    /** 结束字符偏移（不含）；null = 未定位。 */
    sourceEnd: integer("source_end"),
    /** 原文引用，等于 content.slice(sourceStart, sourceEnd)；空串 = 未定位。 */
    sourceQuote: text("source_quote").notNull().default(""),
    /** 审核状态：pending | confirmed | rejected。 */
    confirmState: text("confirm_state").notNull().default("pending"),
    /** 确认时刻，epoch ms；null = 未确认。 */
    confirmedAt: integer("confirmed_at"),
  },
  (t) => [
    // 查询路径：章内顺序唯一。
    uniqueIndex("events_chapter_order_unique").on(t.chapterId, t.order),
    // 查询路径：按项目列出事件（事件表页）。
    index("events_project_idx").on(t.projectId),
    // 查询路径：按章节取事件（大纲/剧本生成）。
    index("events_chapter_idx").on(t.chapterId),
  ],
);

/** 项目级剧本规划工作区：skeleton | strategy | clip_plan。 */
export const scriptWorkspaces = sqliteTable(
  "script_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 工作区类型：skeleton | strategy | clip_plan。 */
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 内容版本号，保存时递增。 */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目 + kind 读写单个工作区（每项目每种一份）。
  (t) => [uniqueIndex("script_ws_unique").on(t.projectId, t.kind)],
);

/**
 * 一集生成的剧本（项目 1:N）。技能产出的每个 `<scriptItem name="…">` 一行；
 * 所有集级制作状态都挂在这张表的 id 上。
 */
export const scriptEpisodes = sqliteTable(
  "script_episodes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 展示/顺序号；关系键用 id，不用它。 */
    episode: integer("episode").notNull().default(1),
    name: text("name").notNull().default(""),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 本集的素材抽取生命周期状态。 */
    extractState: text("extract_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 老库缺值在读取边界归一为 manual。 */
    continuityPolicy: text("continuity_policy")
      .notNull()
      .$type<ContinuityPolicy>()
      .default("manual"),
    /** 一致性检查的执行档位；默认 off，不自动阻断。 */
    continuityEnforcement: text("continuity_enforcement")
      .notNull()
      .$type<ContinuityEnforcement>()
      .default("off"),
    /** warn 级警告的确认记忆（2026-10-09 连贯性确认记忆设计 D-01）；null = 从未确认。 */
    continuityAck: text("continuity_ack", { mode: "json" }).$type<ContinuityAck>(),
    /** 内容版本号，每次保存 +1。 */
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：按项目列剧集。
    index("script_episodes_project_idx").on(t.projectId),
    // 查询路径：老数据按 (projectId, episode) 反查剧集（legacy 回填）。
    index("script_episodes_ep_idx").on(t.projectId, t.episode),
  ],
);

/**
 * 每集对某个基础角色的覆盖（一集一角色一行）。绑定目标多态：可指向
 * `assets` 或 `derived_assets`，由 continuity 写入方校验项目与目标的一致性。
 */
export const episodeCharacterBindings = sqliteTable(
  "episode_character_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    characterAssetId: text("character_asset_id")
      .notNull()
      .references(() => assets.id),
    /** asset | derived_asset；决定 boundAssetId 指向哪张表。 */
    boundAssetKind: text("bound_asset_kind").notNull().default("asset"),
    /** 绑定的目标行 id（多态，无外键）。 */
    boundAssetId: text("bound_asset_id").notNull(),
  },
  (t) => [
    // 查询路径：一集内一个角色只绑一次（写入用 upsert 语义）。
    uniqueIndex("ecb_episode_character_unique").on(t.scriptEpisodeId, t.characterAssetId),
    // 查询路径：按项目清理绑定。
    index("ecb_project_idx").on(t.projectId),
    // 查询路径：按角色反查它被哪些集覆盖。
    index("ecb_character_idx").on(t.characterAssetId),
    // 查询路径：按 (kind, id) 反查绑定目标引用。
    index("ecb_bound_target_idx").on(t.boundAssetKind, t.boundAssetId),
    check("ecb_bound_asset_kind_check", sql`${t.boundAssetKind} IN ('asset','derived_asset')`),
  ],
);

/** 每集的制作工作区（剧集 1:N 工作区种类）；kind 见 shared 的 `ProductionWorkspaceKind`。 */
export const episodeProductionWorkspaces = sqliteTable(
  "episode_production_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    /** 工作区类型：shooting_plan | asset_list | storyboard_table | storyboard_panel | video_tracks 等。 */
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 内容版本号，保存时递增。 */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：一集一种工作区唯一（按项目 + 剧集 + kind 读写）。
    uniqueIndex("ep_prod_ws_unique").on(t.projectId, t.scriptEpisodeId, t.kind),
    // 查询路径：按项目列出/清理全部制作工作区。
    index("ep_prod_ws_project_idx").on(t.projectId),
  ],
);

/** 角色设定文档：姓名、身份、性格、外貌、弧光、说话风格等创作设定。 */
export const characterBios = sqliteTable(
  "character_bios",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    gender: text("gender").notNull().default(""),
    /** 年龄写成文本（可为「少年」这类描述），不存数字。 */
    age: text("age").notNull().default(""),
    identity: text("identity").notNull().default(""),
    personality: text("personality").notNull().default(""),
    appearance: text("appearance").notNull().default(""),
    /** 人物弧光。 */
    arc: text("arc").notNull().default(""),
    speechStyle: text("speech_style").notNull().default(""),
    bio: text("bio").notNull().default(""),
  },
  // 查询路径：按项目列出角色设定。
  (t) => [index("bios_project_idx").on(t.projectId)],
);

/** 世界观设定条目。 */
export const worldbuilding = sqliteTable(
  "worldbuilding",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    /** 条目分类，默认 general。 */
    category: text("category").notNull().default("general"),
    content: text("content").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列出世界观条目。
  (t) => [index("world_project_idx").on(t.projectId)],
);

/** 分集大纲：把章节事件组织成每集的标题、摘要、钩子与付费点。 */
export const episodeOutlines = sqliteTable(
  "episode_outlines",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 集号，从 1 起。 */
    episode: integer("episode").notNull(),
    title: text("title").notNull().default(""),
    summary: text("summary").notNull().default(""),
    /** 本集钩子（结尾悬念）。 */
    hook: text("hook").notNull().default(""),
    /** 是否把付费点放在本集。 */
    paywallPoint: integer("paywall_point", { mode: "boolean" }).notNull().default(false),
    /** 本集覆盖的 `chapter_events.id` 列表。 */
    coveredEventIds: text("covered_event_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** 本集目标时长，单位秒。 */
    durationSec: integer("duration_sec").notNull().default(0),
  },
  // 查询路径：按项目列出分集大纲。
  (t) => [index("outlines_project_idx").on(t.projectId)],
);

/**
 * Legacy: 剧集层之前按项目存的制作工作区（scriptEpisodeId 尚未引入时的形状）。
 *
 * 保留原因：旧库仍有这些行，且项目删除流程要清理它们；读写入口已迁到
 * `episode_production_workspaces`。清偿条件：确认没有旧库/旧路径读取后，随下一次
 * baseline 迁移删除本表。
 */
export const productionWorkspaces = sqliteTable(
  "production_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 旧工作区类型：shooting_plan | asset_list | storyboard_table | storyboard_panel | video_tracks。 */
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目 + kind 取旧项目级工作区。
  (t) => [uniqueIndex("prod_ws_unique").on(t.projectId, t.kind)],
);

// ── 资产与媒体 ──────────────────────────────────────────────────────────────────

/**
 * 项目资产（角色/场景/道具/片段/音频）。跨项目复用经 join 行挂接，不在这里复制行。
 *
 * 所有 `*Path` 列存 Data Root 相对路径；`null` 表示该图/文件还没产生，不表示生成失败
 * （失败看 `generationState` + `errorReason`）。
 */
export const assets = sqliteTable(
  "assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 资产类型：character | scene | prop | clip | audio，另有游戏/广告场景的扩展值（见 shared `AssetType`）。 */
    type: text("type").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    prompt: text("prompt").notNull().default(""),
    /** unauthored | authored | failed —— 见 promptGeneration.ts::authorObjectPrompt。 */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    /** 用户上传的参考图；null = 没有参考图。 */
    referenceImagePath: text("reference_image_path"),
    /** 生成出的设定图；null = 还没生成。 */
    generatedImagePath: text("generated_image_path"),
    /** 生成状态机（GenerationState 取值）。 */
    generationState: text("generation_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** Legacy: 老 JSON 数组，剧集关联改由 `script_episode_assets` 承载；仍在双写，全部读取方改走 join 表后删除。 */
    relatedScriptIds: text("related_script_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** Legacy: 老 JSON 数组，分镜关联改由 `storyboard_assets` 承载；仍在双写，全部读取方改走 join 表后删除。 */
    relatedStoryboardIds: text("related_storyboard_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** 绑定的音色 profile（`voice_profiles.id`）；null = 未绑定。同一项目内一个音色只能属于一个角色。 */
    voiceProfileId: text("voice_profile_id").references((): AnySQLiteColumn => voiceProfiles.id),
    /** 音色锁定时刻，epoch ms；非空 = 锁定，自动匹配跳过该角色。 */
    voiceLockedAt: integer("voice_locked_at"),
    /** 音色绑定任务状态机。 */
    voiceBindState: text("voice_bind_state").notNull().default("idle"),
    /** 角色音色/音频资产的媒体文件（data ref）；null = 尚未产出。 */
    filePath: text("file_path"),
    /** 开放的扩展元数据，含宣发功能卡等场景专用结构。 */
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 三视图时保留源设定图；null = 普通单体资产。 */
    sheetKind: text("sheet_kind"),
    /**
     * 用户确认过的角色设定板图（data ref）；与当前设定图（生成图，缺省为参考图）一致才算已确认，
     * 重新生成使当前图变化后确认自动失效。只对角色类生效，其余类型恒为 null。
     */
    sheetConfirmedImagePath: text("sheet_confirmed_image_path"),
    /** 跨资产类型的标签数组（additive，默认空）。 */
    tags: text("tags", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** true 时该资产出现在每集的「项目资产库」分组里，除非被显式关联
     * （并集语义；不改变显式挂载）。 */
    projectDefaultVisible: integer("project_default_visible", { mode: "boolean" })
      .notNull()
      .default(true),
    /** 场景光影基准（`LightingSpec` 规范 JSON）；只有场景资产可设，null = 未设置，唯一写者是 `setSceneLightingBaseline`。 */
    lightingBaseline: text("lighting_baseline"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列资产；按类型过滤。
  (t) => [
    index("assets_project_idx").on(t.projectId),
    index("assets_type_idx").on(t.type),
    // 库层兜底：一个音色在项目内只能绑给一个角色。
    uniqueIndex("assets_voice_profile_unique")
      .on(t.projectId, t.voiceProfileId)
      .where(sql`${t.voiceProfileId} IS NOT NULL`),
  ],
);

/** 基础资产的派生资产（三视图、表情网格、服装道具表等），永远挂在一个基础资产下。 */
export const derivedAssets = sqliteTable(
  "derived_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 基础资产 id；派生资产不独立存在。 */
    baseAssetId: text("base_asset_id")
      .notNull()
      .references(() => assets.id),
    /** 派生类型：pose | expression_grid | costume_prop_sheet 等。 */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    prompt: text("prompt").notNull().default(""),
    /** unauthored | authored | failed —— 见 promptGeneration.ts::authorObjectPrompt。 */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    referenceImagePath: text("reference_image_path"),
    /** 生成结果图（data ref）；null = 还没生成。 */
    generatedImagePath: text("generated_image_path"),
    generationState: text("generation_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 使用场景说明，进提示词。 */
    usageScenario: text("usage_scenario").notNull().default(""),
    /** 任意视角衍生的视角规格（`ViewAngleSpec` 规范 JSON）；只有视角衍生行非空。 */
    viewSpec: text("view_spec"),
    /** 跨资产类型的标签数组（additive，默认空）。 */
    tags: text("tags", { mode: "json" }).notNull().$type<string[]>().default([]),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：按项目列出派生资产。
    index("derived_project_idx").on(t.projectId),
    // 查询路径：按基础资产列出它的派生（资产抽屉）。
    index("derived_base_idx").on(t.baseAssetId),
  ],
);

/**
 * 剧集 N:N 资产的使用 join（取代 `assets.relatedScriptIds`）。
 *
 * `assetId` 按 `assetKind` 指向 `assets` 或 `derived_assets`，所以不设单一外键。
 */
export const scriptEpisodeAssets = sqliteTable(
  "script_episode_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    /** 资产 id（多态，按 assetKind 解释）。 */
    assetId: text("asset_id").notNull(),
    /** 资产类别：asset | derived_asset。 */
    assetKind: text("asset_kind").notNull().default("asset"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：同集同资产同类型只挂一次（写入用去重语义）。
    uniqueIndex("sea_unique").on(t.scriptEpisodeId, t.assetId, t.assetKind),
    // 查询路径：按项目清理/统计关联。
    index("sea_project_idx").on(t.projectId),
    // 查询路径：资产引用反查（某资产被哪些集使用）。
    index("sea_asset_idx").on(t.assetId),
  ],
);

/** 图流：以参考图 + 提示词生成图片的一次记录，可挂到某个目标对象上。 */
export const imageFlows = sqliteTable(
  "image_flows",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull().default(""),
    /** 参考图 data ref 列表；顺序即送图顺序。 */
    referenceImagePaths: text("reference_image_paths", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    prompt: text("prompt").notNull(),
    model: text("model").notNull(),
    /** 输出画幅，如 9:16；默认取项目默认值。 */
    aspectRatio: text("aspect_ratio").notNull().default(DEFAULT_VIDEO_RATIO),
    /** 输出档位，如 720p；默认取项目默认值。 */
    quality: text("quality").notNull().default(DEFAULT_RESOLUTION),
    styleNote: text("style_note").notNull().default(""),
    /** 结果图（data ref）；null = 还没生成。 */
    resultImagePath: text("result_image_path"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 挂接目标的类型（多态）；null = 只是独立图流。 */
    targetKind: text("target_kind"),
    /** 挂接目标的 id；与 targetKind 配对。 */
    targetId: text("target_id"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按项目列出图流。
  (t) => [index("flows_project_idx").on(t.projectId)],
);

// ── 分镜、视频轨与候选 ──────────────────────────────────────────────────────────────

/**
 * 分镜行：一集里的一个镜头（图 + 台词 + 走位）；`scriptEpisodeId` 是它的持久归属。
 *
 * `episode` 只是展示序号（老行没有 scriptEpisodeId 时按它回填）；关系一律用 id。
 */
export const storyboards = sqliteTable(
  "storyboards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 持久归属：生成这行的剧本集；null = 老行还没回填。 */
    scriptEpisodeId: text("script_episode_id"),
    /** 展示/顺序号；关系键是 `scriptEpisodeId`。 */
    episode: integer("episode").notNull().default(1),
    /** 场号，同一集内分组用；0 = 未分场。 */
    sceneNo: integer("scene_no").notNull().default(0),
    /** 集内镜头顺序。 */
    order: integer("ord").notNull(),
    /** 镜头时长，单位秒。 */
    durationSec: real("duration_sec").notNull().default(3),
    /** 承载该镜头的视频轨 id；null = 还没成轨。 */
    trackId: text("track_id"),
    visualPrompt: text("visual_prompt").notNull().default(""),
    /** unauthored | authored | failed —— 见 promptGeneration.ts::authorObjectPrompt。 */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    /** 结构化镜头描述 JSON（景别、机位、运镜等）。 */
    videoDesc: text("video_desc", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** Legacy: 老 JSON 数组，分镜-资产关联改由 `storyboard_assets` 承载；仍在双写，全部读取方改走 join 表后删除。 */
    relatedAssetIds: text("related_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** 分镜图（data ref）；null = 还没生成。 */
    imagePath: text("image_path"),
    /** 是否需要出图；false = 复用既有图或手工指定，不排队。 */
    needsImageGeneration: integer("needs_image_generation", { mode: "boolean" })
      .notNull()
      .default(true),
    /** 出图状态机（GenerationState 取值）。 */
    generationState: text("generation_state").notNull().default("idle"),
    failureReason: text("failure_reason"),
    /** 重试记录 [{ at, reason }]；只追加，用于解释为何重试。 */
    retries: text("retries", { mode: "json" })
      .notNull()
      .$type<{ at: number; reason: string }[]>()
      .default([]),
    /** 台词字幕文本。 */
    subtitle: text("subtitle").notNull().default(""),
    /** 台词配音（TTS）文件 data ref；null = 还没配音。 */
    audioPath: text("audio_path"),
    /** 配音状态机（GenerationState 取值）。 */
    audioState: text("audio_state").notNull().default("idle"),
    audioError: text("audio_error"),
    /** 空间走位（A-1）；`{}` = 没有走位，见 StoryboardBlockingSchema。 */
    blocking: text("blocking", { mode: "json" }).notNull().$type<StoryboardBlocking>().default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：`project` 列项目分镜、`episode` 按展示集号、`script_ep` 按持久归属取整集分镜。
  (t) => [
    index("storyboards_project_idx").on(t.projectId),
    index("storyboards_episode_idx").on(t.projectId, t.episode),
    index("storyboards_script_ep_idx").on(t.scriptEpisodeId),
  ],
);

/**
 * 有序的分镜 N:N 资产 join（取代 `relatedAssetIds`）。
 *
 * 分镜出图时按 `order` 把关联资产图当作参考图；`assetId` 按 `assetKind` 指向
 * `assets` 或 `derived_assets`。
 */
export const storyboardAssets = sqliteTable(
  "storyboard_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    storyboardId: text("storyboard_id")
      .notNull()
      .references(() => storyboards.id),
    /** 资产 id（多态，按 assetKind 解释）。 */
    assetId: text("asset_id").notNull(),
    /** 资产类别：asset | derived_asset。 */
    assetKind: text("asset_kind").notNull().default("asset"),
    /** 参考图顺序，从 0 起。 */
    order: integer("ord").notNull().default(0),
  },
  // 查询路径：同分镜同资产同类型只挂一次；按项目清理。
  (t) => [
    uniqueIndex("sba_unique").on(t.storyboardId, t.assetId, t.assetKind),
    index("sba_project_idx").on(t.projectId),
  ],
);

/** 视频轨：一次视频生成单元，可聚合多条分镜（membership 见 `video_track_storyboards`）。 */
export const videoTracks = sqliteTable(
  "video_tracks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 持久归属：这条轨属于哪一集；null = 老行还没回填。 */
    scriptEpisodeId: text("script_episode_id"),
    /** 集内轨顺序。 */
    order: integer("ord").notNull(),
    /** Legacy: 一对一分镜指针；新代码用 `video_track_storyboards`，仅老数据回填时读。 */
    storyboardId: text("storyboard_id"),
    prompt: text("prompt").notNull().default(""),
    /** Legacy: 老 JSON 数组，参考图改由 `video_track_references` 承载；仍在双写，全部读取方改走 join 表后删除。 */
    referenceAssetIds: text("reference_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** 首帧图（data ref）；null = 没有。 */
    storyboardImagePath: text("storyboard_image_path"),
    /** 尾帧图（data ref）；null = 不是首尾帧模式。 */
    lastFrameImagePath: text("last_frame_image_path"),
    /** 目标视频时长，单位秒。 */
    durationSec: real("duration_sec").notNull().default(5),
    /** 指定模型；null = 跟随模型解析的默认值。 */
    model: text("model"),
    /** 当前选中的候选 id（指向 `video_candidates`）；null = 还没选。 */
    selectedCandidateId: text("selected_candidate_id"),
    /** 远端任务 id，提交成功即刻写入，轮询与恢复用它。 */
    remoteJobId: text("remote_job_id"),
    /** 提交时冻结的 GenerationSnapshot JSON 引用。 */
    generationSnapshotRef: text("generation_snapshot_ref"),
    /** null 时回退到项目级 `videoRatio`。 */
    aspectRatio: text("aspect_ratio"),
    /** null 时回退到项目级 `imageQuality`。 */
    resolution: text("resolution"),
    state: text("state").notNull().default("idle"),
    failureReason: text("failure_reason"),
    /** Legacy: 老 JSON 数组，音频参考改由 `video_track_references`（sourceKind=audio）承载。 */
    audioAssetIds: text("audio_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列轨；按剧集取整集轨。
  (t) => [
    index("tracks_project_idx").on(t.projectId),
    index("tracks_script_ep_idx").on(t.scriptEpisodeId),
  ],
);

/** 宣发批量循环：`params` 是启动时的参数快照（不可变），`state`/`stopRequested` 是可变生命周期。 */
export const promoBatchRuns = sqliteTable(
  "promo_batch_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull().default(""),
    /** 循环参数快照 JSON；启动后不再改，保证重放同一批参数。 */
    params: text("params", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    /** 循环状态机。 */
    state: text("state").notNull().default("pending"),
    /** 用户请求停止的标记；worker 在步骤边界读取，不强杀进行中的一步。 */
    stopRequested: integer("stop_requested", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列批量循环。
  (t) => [index("promo_batch_runs_project_idx").on(t.projectId)],
);

/**
 * 有序的轨 1:N 分镜成员关系——一次视频生成可以聚合共享轨分组的多条分镜。
 */
export const videoTrackStoryboards = sqliteTable(
  "video_track_storyboards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id),
    storyboardId: text("storyboard_id")
      .notNull()
      .references(() => storyboards.id),
    /** 在轨内的拼接顺序，从 0 起。 */
    order: integer("ord").notNull().default(0),
  },
  // 查询路径：`vts_unique` 保证同轨同分镜只挂一次；`project` 按项目清理，`storyboard` 反查所属轨。
  (t) => [
    uniqueIndex("vts_unique").on(t.videoTrackId, t.storyboardId),
    index("vts_project_idx").on(t.projectId),
    index("vts_storyboard_idx").on(t.storyboardId),
  ],
);

/**
 * 有序的轨 N:N 媒体引用（取代 `referenceAssetIds` / `audioAssetIds`）。
 *
 * `sourceKind`：asset | derived_asset | storyboard_image | audio；
 * `role`：first_frame | last_frame | reference_image | voice | bgm 等。
 */
export const videoTrackReferences = sqliteTable(
  "video_track_references",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id),
    /** 引用来源类别：asset | derived_asset | storyboard_image | audio。 */
    sourceKind: text("source_kind").notNull(),
    /** 被引用行的 id（多态，按 sourceKind 解释）。 */
    sourceId: text("source_id").notNull(),
    /** 引用角色：first_frame | last_frame | reference_image | voice | bgm 等。 */
    role: text("role").notNull().default("reference_image"),
    /** 同角色内的顺序，从 0 起。 */
    order: integer("ord").notNull().default(0),
    /** 该素材的停留时长，单位秒；null = 不适用（如普通参考图）。 */
    holdSec: real("hold_sec"),
    /** 片段说明（宣发/走位用）；null = 无。 */
    segmentNote: text("segment_note"),
  },
  // 查询路径：`vtr_unique` 去重（同轨同来源同角色一次）；`project` 按项目清理。
  (t) => [
    uniqueIndex("vtr_unique").on(t.videoTrackId, t.sourceKind, t.sourceId, t.role),
    index("vtr_project_idx").on(t.projectId),
  ],
);

/** 视频候选：轨一次生成的产物，含远端任务与恢复状态。 */
export const videoCandidates = sqliteTable(
  "video_candidates",
  {
    id: text("id").primaryKey(),
    trackId: text("track_id")
      .notNull()
      .references(() => videoTracks.id),
    projectId: text("project_id").notNull(),
    /** 视频文件（data ref）；null = 还没落盘。 */
    filePath: text("file_path"),
    /** 提交它的任务行 id；null = 非任务路径产生。 */
    taskId: text("task_id"),
    /** 远端 provider id；null = 无远端任务。 */
    remoteProviderId: text("remote_provider_id"),
    remoteModel: text("remote_model"),
    remoteJobId: text("remote_job_id"),
    /** 远端返回的原始状态串（provider 口径，不归一）。 */
    remoteState: text("remote_state"),
    /**
     * 恢复状态：none | pending | blocked | ignored | recovered | interrupted | abandoned。
     * 失败终态（failed / expired）一律用 ignored，不用 recovered；interrupted 停止自动轮询等用户重查。
     */
    recoveryState: text("recovery_state").notNull().default("none"),
    /** 提交给远端的时刻，epoch ms；null = 未提交。 */
    remoteSubmittedAt: integer("remote_submitted_at"),
    /** 最近一次轮询时刻，epoch ms。 */
    lastPolledAt: integer("last_polled_at"),
    /** 下次可轮询时刻，epoch ms；轮询扫描用它做退避。 */
    recoverAfter: integer("recover_after"),
    /** 冻结输入指纹；与当前轨参数不一致说明结果已过期。 */
    inputFingerprint: text("input_fingerprint"),
    /** 提交时冻结的 GenerationSnapshot JSON；恢复时读它而不是重读轨参数。 */
    generationSnapshotRef: text("generation_snapshot_ref"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 视频时长，单位秒。 */
    durationSec: real("duration_sec").notNull().default(0),
    /** 候选来源：generated（默认）| lipsync | backfilled。 */
    origin: text("origin").notNull().default("generated"),
    /** 来源候选 id（复制/回填而来）；null = 原生生成。 */
    sourceCandidateId: text("source_candidate_id"),
    /** 来源轨 id（跨轨复制/回填）；null = 本轨原生生成。 */
    sourceTrackId: text("source_track_id"),
    /** 派发时预占的计费幂等引用；恢复时靠它复用同一次计费。 */
    billingReference: text("billing_reference"),
    /** 连续「查询中断类」失败的起点，epoch ms；健康时为 null。 */
    recoveryFailingSince: integer("recovery_failing_since"),
    /** 连续遇到远端结果链接过期的次数；成功入库后清零。 */
    linkRefreshCount: integer("link_refresh_count").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`candidates_track_idx` 按轨列候选；`candidates_state_recover_idx` 供远端恢复扫描（状态 + 下次轮询时间）。
  (t) => [
    index("candidates_track_idx").on(t.trackId),
    index("candidates_state_recover_idx").on(t.state, t.recoverAfter),
  ],
);

/**
 * 媒体候选：一次生成操作的产物，含原生音画模型（H3、Seedance 2.5）的
 * 音视频合一输出。`hasNativeAudio = true` 时 `filePath` 指向的视频文件自带音轨，
 * 不需要另出音频文件或做 TTS。
 */
export const mediaCandidates = sqliteTable(
  "media_candidates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /**
     * Legacy: 归属 scope 的兼容投影（D-022）。新写入从 scope 推导，创建台的查询真相是
     * `scopeId`；可空纯文本（无外键），投影一致性由 scope 审计修，不用级联（否则会挡住项目清理）。
     */
    scopeId: text("scope_id"),
    /** 目标类别：asset | derived_asset | storyboard | image_flow | voice_profile | delivery_timeline | delivery_compilation（多态，与 targetId 配对）。 */
    targetKind: text("target_kind").notNull(),
    /** 目标行 id（多态，无外键）。 */
    targetId: text("target_id").notNull(),
    /** 媒体类别：image | video | audio。 */
    mediaKind: text("media_kind").notNull(),
    /** 媒体文件（data ref）；null = 还没产出。 */
    filePath: text("file_path"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** 是否被用户选为采用结果。 */
    selected: integer("selected", { mode: "boolean" }).notNull().default(false),
    /** 实际使用的提示词；null = 未记录。 */
    prompt: text("prompt"),
    /** 实际使用的模型；null = 未记录。 */
    model: text("model"),
    /** 冻结的 GenerationSnapshot JSON，取自那次图片/视频请求。 */
    generationSnapshotRef: text("generation_snapshot_ref"),
    /** prompt/model/参考内容的稳定指纹，用于判断结果是否过期。 */
    inputFingerprint: text("input_fingerprint"),
    /** 整镜录音所用的有效对白，与逐句检查点及视觉门指纹独立。 */
    dialogueSourceHash: text("dialogue_source_hash"),
    /** 该视频候选的流里是否自带音轨。原生音画来自音视频合一模型
     * （H3 FL2VA/Ref2VA、Seedance 2.5），不需要单独的 TTS/音频生成；
     * 需要独立音轨的老候选为 false 或 NULL。 */
    hasNativeAudio: integer("has_native_audio", { mode: "boolean" }).notNull().default(false),
    /** 候选血缘：衍生方式（`MediaDerivationKind`）；null = 原生生成 / 上传 / 回填。 */
    derivationKind: text("derivation_kind"),
    /** 候选血缘：按 `MediaDerivationParamsSchema` 校验后的规范 JSON；null 当且仅当 `derivationKind` 为 null。 */
    derivationParams: text("derivation_params"),
    /** 候选血缘：由产生它的任务决定的幂等键，重启续跑据此不重复登记。 */
    derivationKey: text("derivation_key"),
    createdAt: integer("created_at").notNull(),
    /** 选中时刻，epoch ms；null = 未选中。 */
    selectedAt: integer("selected_at"),
  },
  // 查询路径：`target` 按目标取候选、`selected` 取已选、`native_audio` 统计原生音画、`scope` 供创建台按 scope 分页。
  (t) => [
    index("media_candidates_target_idx").on(t.projectId, t.targetKind, t.targetId, t.mediaKind),
    index("media_candidates_selected_idx").on(t.projectId, t.selected),
    index("media_candidates_native_audio_idx").on(t.projectId, t.hasNativeAudio),
    index("media_candidates_scope_idx").on(t.scopeId, t.createdAt),
    // 查询路径：衍生登记按幂等键查重；NULL 不参与唯一约束。
    uniqueIndex("media_candidates_derivation_key_idx").on(t.projectId, t.derivationKey),
  ],
);

/**
 * 衍生候选的有序来源：来源候选与非候选输入（蒙版、标记合成图、拼接片段）。
 *
 * `sourceCandidateId` 刻意不设外键：父候选可被删除，血缘仍由冻结的 `sourceRef` 描述字节。
 */
export const mediaCandidateSources = sqliteTable(
  "media_candidate_sources",
  {
    candidateId: text("candidate_id")
      .notNull()
      .references(() => mediaCandidates.id, { onDelete: "cascade" }),
    /** 来源顺序，从 0 起。 */
    ordinal: integer("ordinal").notNull(),
    projectId: text("project_id").notNull(),
    /** 来源角色：base | mask | markup | segment。 */
    role: text("role").notNull(),
    /** 来源候选 id；mask / markup 恒为 null。 */
    sourceCandidateId: text("source_candidate_id"),
    /** 实际使用字节的 data ref，冻结，不随父候选变化。 */
    sourceRef: text("source_ref").notNull(),
    /** 登记时对 `sourceRef` 的内容摘要；读不到为 null。 */
    sourceSha256: text("source_sha256"),
  },
  // 查询路径：候选条上「来自 / 子候选」按来源候选反查。
  (t) => [
    primaryKey({ columns: [t.candidateId, t.ordinal] }),
    index("media_candidate_sources_parent_idx").on(t.projectId, t.sourceCandidateId),
  ],
);

// ── 拉片 ──────────────────────────────────────────────────────────────────────────

/**
 * 拉片报告：引用一个项目范围内的参考视频媒体版本，加创建时冻结的参数。
 *
 * 换参数重拉是新建一行；字节只在 Data Root，本表不存参考片。
 */
export const referenceBreakdowns = sqliteTable(
  "reference_breakdowns",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    sourceMediaVersionId: text("source_media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    title: text("title").notNull().default(""),
    /** `BreakdownParams`，创建时冻结。 */
    params: text("params", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** 探测结果 `{ durationMs, width, height, fps, hasAudio }`；null = 尚未探测。 */
    sourceFacts: text("source_facts", { mode: "json" }).$type<Record<string, unknown> | null>(),
    /** queued | running | succeeded | failed | cancelled（画面部分）。 */
    state: text("state").notNull().default("queued"),
    /** probe | scan | frames | vision | summary | done。 */
    phase: text("phase").notNull().default("probe"),
    /** `{ segmentsDone, segmentsTotal, shotsDone, shotsTotal }`，整数。 */
    progress: text("progress", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 分段扫描断点，重启续跑据此跳过已完成的段。 */
    scanCheckpoint: text("scan_checkpoint", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    /** 整段节奏摘要；null = 尚未计算。 */
    rhythm: text("rhythm", { mode: "json" }).$type<Record<string, unknown> | null>(),
    /** not_requested | unavailable | pending | done | partial。 */
    visionState: text("vision_state").notNull().default("not_requested"),
    /** 首次视觉调用前冻结的实际模型 ref。 */
    visionModelRef: text("vision_model_ref"),
    /** `BreakdownDialogue`；默认未识别。 */
    dialogue: text("dialogue", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({ state: "unrecognized", reason: "not_started" }),
    /** 当前画面任务；迟到终态按它判定是否过期。 */
    taskId: text("task_id"),
    /** 稳定诊断码；终态成功时清空。 */
    failureCode: text("failure_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：列表页按项目倒序；参考片媒体版本的引用计数（GC）。
  (t) => [
    index("reference_breakdowns_project_idx").on(t.projectId, t.createdAt),
    index("reference_breakdowns_source_idx").on(t.sourceMediaVersionId),
  ],
);

/** 拉片镜头：半开区间 `[startMs, endMs)`，相对参考片起点。 */
export const referenceBreakdownShots = sqliteTable(
  "reference_breakdown_shots",
  {
    id: text("id").primaryKey(),
    breakdownId: text("breakdown_id")
      .notNull()
      .references(() => referenceBreakdowns.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    /** 镜头序号，从 0 起。 */
    ord: integer("ord").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    /** 开启本镜的切点评分（0～1）；首镜为 null。 */
    cutScore: real("cut_score"),
    /** 代表帧 data ref（镜头 50% 处）；null = 未抽。 */
    keyframeRef: text("keyframe_ref"),
    /** pending | done | failed | skipped_limit | not_requested | unavailable。 */
    visionState: text("vision_state").notNull().default("pending"),
    /** 镜头视觉说明加 `promptVersion` / `modelRef`；null = 无。 */
    vision: text("vision", { mode: "json" }).$type<Record<string, unknown> | null>(),
    /** `[{ startMs, endMs, text }]`，按与镜头区间重叠分配。 */
    dialogueLines: text("dialogue_lines", { mode: "json" })
      .notNull()
      .$type<unknown[]>()
      .default([]),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：报告按镜头序读取（唯一）；按项目清除与授权。
  (t) => [
    uniqueIndex("reference_breakdown_shots_ord_unique").on(t.breakdownId, t.ord),
    index("reference_breakdown_shots_project_idx").on(t.projectId),
  ],
);

/**
 * 「作为参考」的分镜建议值：只存建议，采纳一律经分镜写入 owner。
 *
 * 不挂在报告 JSON 上（要按分镜反查、字段级生命周期不同），也不进 `videoDesc`（它是视频提示词的唯一事实来源）。
 */
export const storyboardReferenceSuggestions = sqliteTable(
  "storyboard_reference_suggestions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    storyboardId: text("storyboard_id")
      .notNull()
      .references(() => storyboards.id, { onDelete: "cascade" }),
    breakdownId: text("breakdown_id")
      .notNull()
      .references(() => referenceBreakdowns.id, { onDelete: "cascade" }),
    shotId: text("shot_id")
      .notNull()
      .references(() => referenceBreakdownShots.id, { onDelete: "cascade" }),
    /** `{ shotSize?, cameraMovement?, durationSec? }`。 */
    suggested: text("suggested", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** 创建时分镜当前值（同三字段），用于展示「当前 → 建议」。 */
    baseline: text("baseline", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    /** `{ [field]: "pending" | "adopted" | "dismissed" }`，只含 `suggested` 里有的字段。 */
    fieldStates: text("field_states", { mode: "json" }).notNull().$type<Record<string, string>>(),
    /** 每个已采纳字段在采纳前一刻的分镜值，撤销用。 */
    adoptedPrevious: text("adopted_previous", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** pending | resolved | superseded。 */
    state: text("state").notNull().default("pending"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：一个分镜同时最多一条待处理建议（部分唯一）；按拉片取建议。
  (t) => [
    uniqueIndex("storyboard_reference_suggestions_pending_unique")
      .on(t.storyboardId)
      .where(sql`${t.state} = 'pending'`),
    index("storyboard_reference_suggestions_breakdown_idx").on(t.projectId, t.breakdownId),
  ],
);

// ── 交付质量与变体────────────────────────────────────────────────────────────────

/**
 * 一次不可变的交付质量评估。候选引用是多态的：同一套门同时保护片段合成、
 * 交付资产与交付变体。
 */
export const deliveryGateRuns = sqliteTable(
  "delivery_gate_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** 被评估对象的类别（多态，与 candidateId 配对）。 */
    candidateKind: text("candidate_kind").notNull(),
    candidateId: text("candidate_id").notNull(),
    /** 评估所用规则版本。 */
    policyVersion: text("policy_version").notNull(),
    /** 被评估内容的指纹；内容变了同一 policy 也要重跑。 */
    sourceFingerprint: text("source_fingerprint").notNull(),
    /** 评估状态：pending | pass | manual | fail | stale | unchecked。 */
    status: text("status").notNull().default("pending"),
    /** 人工裁决内容（JSON）；null = 纯自动评估。 */
    manualDecision: text("manual_decision", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 评估完成时刻，epoch ms；null = 还在进行。 */
    completedAt: integer("completed_at"),
  },
  // 查询路径：同目标 + 同 policy + 同指纹只评估一次（幂等键）；按目标取历史；按项目列状态。
  (t) => [
    uniqueIndex("delivery_gate_runs_fingerprint_unique").on(
      t.projectId,
      t.candidateKind,
      t.candidateId,
      t.policyVersion,
      t.sourceFingerprint,
    ),
    index("delivery_gate_runs_candidate_idx").on(
      t.projectId,
      t.candidateKind,
      t.candidateId,
      t.createdAt,
    ),
    index("delivery_gate_runs_status_idx").on(t.projectId, t.status, t.updatedAt),
  ],
);

/** 一次门评估产出的具名证据（完整性/规格/视觉/人工）。 */
export const deliveryGateResults = sqliteTable(
  "delivery_gate_results",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    gateRunId: text("gate_run_id")
      .notNull()
      .references(() => deliveryGateRuns.id, { onDelete: "cascade" }),
    /** 检查来源：completeness | spec | visual | manual | quality_evidence。 */
    checkSource: text("check_source").notNull(),
    /** 检查项 id（同一来源内唯一）。 */
    checkId: text("check_id").notNull(),
    /** 单项结论：pass | fail | manual | unchecked。 */
    status: text("status").notNull(),
    /** 规则出处（规则表／策略条目的标识）。 */
    ruleSource: text("rule_source").notNull().default(""),
    /** 期望值（JSON，形状随检查项）。 */
    expected: text("expected", { mode: "json" }).$type<unknown>(),
    /** 实际值（JSON，形状随检查项）。 */
    actual: text("actual", { mode: "json" }).$type<unknown>(),
    /** 人可读的说明。 */
    detail: text("detail").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：一次评估内同来源同检查项唯一；按评估列结果；按项目看失败项。
  (t) => [
    uniqueIndex("delivery_gate_results_check_unique").on(t.gateRunId, t.checkSource, t.checkId),
    index("delivery_gate_results_run_idx").on(t.gateRunId, t.createdAt),
    index("delivery_gate_results_project_status_idx").on(t.projectId, t.status),
  ],
);

/** 不可变的整集交付快照：生命周期字段可变，成员行才是捕获的真相来源。 */
export const deliveryTimelines = sqliteTable(
  "delivery_timelines",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** 业务键（项目内唯一），用于幂等建时间线。 */
    timelineKey: text("timeline_key").notNull(),
    /** 源材料指纹；与当前剪辑不一致时状态转 stale。 */
    sourceFingerprint: text("source_fingerprint").notNull(),
    /** 输出画幅，如 9:16。 */
    aspectRatio: text("aspect_ratio").notNull(),
    /** 交付语言。 */
    locale: text("locale").notNull(),
    /** 交付状态：preview | queued | running | succeeded | failed | cancelled | stale。 */
    status: text("status").notNull().default("preview"),
    /** 执行合片的任务行；null = 还没排。 */
    taskId: text("task_id"),
    /** 合片产出的候选 id；null = 未产出。 */
    outputCandidateId: text("output_candidate_id"),
    /** 失败错误码；null = 无错。 */
    errorCode: text("error_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 开始合片时刻，epoch ms；null = 未开始。 */
    startedAt: integer("started_at"),
    /** 合片结束时刻，epoch ms；null = 未结束。 */
    completedAt: integer("completed_at"),
  },
  // 查询路径：项目内按 key 幂等取时间线；列表按状态；按源指纹找同源时间线。
  (t) => [
    uniqueIndex("delivery_timelines_key_unique").on(t.projectId, t.timelineKey),
    index("delivery_timelines_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("delivery_timelines_source_idx").on(t.projectId, t.sourceFingerprint),
  ],
);

/** 有序的片段成员与冻结进时间线的全部输入。 */
export const deliveryTimelineItems = sqliteTable(
  "delivery_timeline_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    timelineId: text("timeline_id")
      .notNull()
      .references(() => deliveryTimelines.id, { onDelete: "cascade" }),
    /** 片段来自哪一集（restrict：集还在被交付引用时不能删）。 */
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id, { onDelete: "restrict" }),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id, { onDelete: "restrict" }),
    /** 选中的合成候选（restrict：交付引用的候选不能删）。 */
    selectedCompositeId: text("selected_composite_id")
      .notNull()
      .references(() => mediaCandidates.id, { onDelete: "restrict" }),
    /** 时间线内全局顺序。 */
    order: integer("ord").notNull(),
    /** 集内顺序（分集交付时的分组序号）。 */
    episodeOrder: integer("episode_ord").notNull(),
    /** 集内片段顺序。 */
    clipOrder: integer("clip_ord").notNull(),
    /** 片段入点，单位 ms（开区间起点）。 */
    inMs: integer("in_ms").notNull(),
    /** 片段出点，单位 ms（[inMs, outMs) 语义）。 */
    outMs: integer("out_ms").notNull(),
    /** 转场 JSON（类型与时长）。 */
    transition: text("transition", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 音轨 JSON（原声/配乐/音量）。 */
    audio: text("audio", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    /** 字幕 JSON。 */
    subtitle: text("subtitle", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 覆盖层 JSON（贴纸/文字）。 */
    overlay: text("overlay", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** 通过的质量门评估 id 列表。 */
    gateRunIds: text("gate_run_ids", { mode: "json" }).notNull().$type<string[]>().default([]),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`order` 时间线内顺序唯一；`track` 一条轨在一次交付里只出现一次；
  // `project`/`episode` 供分集交付与重排读取。
  (t) => [
    uniqueIndex("delivery_timeline_items_order_unique").on(t.timelineId, t.order),
    uniqueIndex("delivery_timeline_items_track_unique").on(t.timelineId, t.videoTrackId),
    index("delivery_timeline_items_project_idx").on(t.projectId, t.timelineId),
    index("delivery_timeline_items_episode_idx").on(t.timelineId, t.episodeOrder, t.clipOrder),
  ],
);

/** 全片合集：把各集已出厂的成片按集序拼成一部，成员是各集成片而不是镜头。 */
export const deliveryCompilations = sqliteTable(
  "delivery_compilations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** 业务键（项目内唯一），用于幂等建合集。 */
    compilationKey: text("compilation_key").notNull(),
    /** 成员（时间线 id + 时间线源指纹 + 输出候选 id + 出厂门禁运行 id）有序列表的指纹；不一致时转 stale。 */
    sourceFingerprint: text("source_fingerprint").notNull(),
    /** 输出画幅，如 9:16。 */
    aspectRatio: text("aspect_ratio").notNull(),
    /** 交付语言。 */
    locale: text("locale").notNull(),
    /** 状态：preview | queued | running | succeeded | failed | cancelled | stale（同交付时间线）。 */
    status: text("status").notNull().default("preview"),
    /** 执行合集装配的任务行；null = 还没排。 */
    taskId: text("task_id"),
    /** 合集产出的候选 id（`targetKind = delivery_compilation`）；null = 未产出。 */
    outputCandidateId: text("output_candidate_id"),
    /** 失败错误码；null = 无错。 */
    errorCode: text("error_code"),
    /** 集间过渡参数（淡出 / 黑场 / 淡入，单位 ms）；空对象 = 硬切。 */
    transition: text("transition", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 开始装配时刻，epoch ms；null = 未开始。 */
    startedAt: integer("started_at"),
    /** 装配结束时刻，epoch ms；null = 未结束。 */
    completedAt: integer("completed_at"),
  },
  // 查询路径：项目内按 key 幂等取合集；列表按状态。
  (t) => [
    uniqueIndex("delivery_compilations_key_unique").on(t.projectId, t.compilationKey),
    index("delivery_compilations_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    check(
      "delivery_compilations_status_check",
      sql`${t.status} IN ('preview','queued','running','succeeded','failed','cancelled','stale')`,
    ),
  ],
);

/** 合集的有序成员：每集一条，冻结所用的时间线、输出候选与出厂门禁运行。 */
export const deliveryCompilationMembers = sqliteTable(
  "delivery_compilation_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    compilationId: text("compilation_id")
      .notNull()
      .references(() => deliveryCompilations.id, { onDelete: "cascade" }),
    /** 合集内顺序，从 0 开始，按剧集序号升序。 */
    ord: integer("ord").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id, { onDelete: "restrict" }),
    timelineId: text("timeline_id")
      .notNull()
      .references(() => deliveryTimelines.id, { onDelete: "restrict" }),
    /** 该集成片的输出候选。 */
    outputCandidateId: text("output_candidate_id")
      .notNull()
      .references(() => mediaCandidates.id, { onDelete: "restrict" }),
    /** 该集出厂门禁的 pass 运行。 */
    outputGateRunId: text("output_gate_run_id")
      .notNull()
      .references(() => deliveryGateRuns.id, { onDelete: "restrict" }),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按合集取有序成员；同一集在合集内只出现一次。
  (t) => [
    uniqueIndex("delivery_compilation_members_order_unique").on(t.compilationId, t.ord),
    uniqueIndex("delivery_compilation_members_episode_unique").on(
      t.compilationId,
      t.scriptEpisodeId,
    ),
    index("delivery_compilation_members_project_idx").on(t.projectId, t.compilationId),
  ],
);

/** 单轴实验分组；画幅与语言是交付维度，不参与分组。 */
export const deliveryVariantGroups = sqliteTable(
  "delivery_variant_groups",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** 业务键（项目内唯一）。 */
    groupKey: text("group_key").notNull(),
    /** 实验对象类别（多态）。 */
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    /** 试验轴（如 hook/thumbnail）。 */
    axis: text("axis").notNull(),
    /** 基线成员 id；null = 还没定基线。 */
    baselineMemberId: text("baseline_member_id"),
    /** 获胜成员 id；null = 还没评。 */
    winnerMemberId: text("winner_member_id"),
    /** 评审人标识。 */
    winnerReviewer: text("winner_reviewer"),
    /** 选择理由。 */
    winnerReason: text("winner_reason"),
    /** 定胜时刻，epoch ms；null = 未定。 */
    winnerAt: integer("winner_at"),
    /** 分组状态；默认 active。 */
    status: text("status").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：项目内按 key 取分组；按目标 + 时间列某对象的实验。
  (t) => [
    uniqueIndex("delivery_variant_groups_key_unique").on(t.projectId, t.groupKey),
    index("delivery_variant_groups_target_idx").on(
      t.projectId,
      t.targetKind,
      t.targetId,
      t.updatedAt,
    ),
  ],
);

/** 成员血缘持久化：重新生成只会替代某个成员，不会替换整组基线。 */
export const deliveryVariantMembers = sqliteTable(
  "delivery_variant_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => deliveryVariantGroups.id, { onDelete: "cascade" }),
    /** 成员所指对象类别（多态）。 */
    candidateKind: text("candidate_kind").notNull(),
    candidateId: text("candidate_id").notNull(),
    /** 该成员在试验轴上的取值。 */
    axisValue: text("axis_value").notNull(),
    /** 该成员的画幅（交付维度）。 */
    aspectRatio: text("aspect_ratio").notNull(),
    /** 该成员的语言（交付维度）。 */
    locale: text("locale").notNull(),
    /** 所属分组的基线成员 id；null = 不是基线。 */
    baselineMemberId: text("baseline_member_id"),
    /** 由哪个成员派生而来；null = 全新生成。 */
    sourceMemberId: text("source_member_id"),
    /** 被本成员替代的成员 id；null = 没替代（血缘链）。 */
    supersedesMemberId: text("supersedes_member_id"),
    /** 来源批次 id（宣发循环等）；null = 非批次。 */
    batchId: text("batch_id"),
    /** 来源片段 id；null = 非片段级。 */
    clipId: text("clip_id"),
    /** 生成任务 id；null = 非任务产出。 */
    taskId: text("task_id"),
    /** 关联的质量门评估；评估删除时置 null。 */
    gateRunId: text("gate_run_id").references(() => deliveryGateRuns.id, {
      onDelete: "set null",
    }),
    /** 实验标签 JSON。 */
    tags: text("tags", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    /** 结果指标 JSON；null = 还没结果。 */
    outcome: text("outcome", { mode: "json" }).$type<Record<string, unknown> | null>(),
    /** active | superseded（被同组后续成员替代）。 */
    status: text("status").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：组内同对象只挂一次；按组列成员；按批次/片段取成员；按血缘查替代关系。
  (t) => [
    uniqueIndex("delivery_variant_members_candidate_unique").on(
      t.groupId,
      t.candidateKind,
      t.candidateId,
    ),
    index("delivery_variant_members_group_idx").on(t.groupId, t.status, t.createdAt),
    index("delivery_variant_members_clip_idx").on(t.projectId, t.batchId, t.clipId),
    index("delivery_variant_members_lineage_idx").on(t.groupId, t.supersedesMemberId),
  ],
);

// ── 任务、供应商与模型绑定 ────────────────────────────────────────────────────────────

/**
 * 任务中心的任务行：`type` 来自共享 `TaskType`，`state` 是队列自身状态
 * （pending | running | succeeded | failed | cancelled），不与生成对象生命周期混用。
 */
export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /**
     * Legacy: 归属 scope 的兼容投影（D-022）。新写入从 scope 推导，创建台的查询真相是
     * `scopeId`；可空纯文本（无外键），投影一致性由 scope 审计修，不用级联（否则会挡住项目清理）。
     */
    scopeId: text("scope_id"),
    /** TaskType 取值；新增类型必须同时注册 worker（见 taskCapabilities）。 */
    type: text("type").notNull(),
    /** 关联的业务对象 { kind, id }；null = 不绑定具体对象。 */
    relatedObject: text("related_object", { mode: "json" }).$type<{
      kind: string;
      id: string;
    } | null>(),
    /** 指定模型；null = 由模型解析按全局默认决定。 */
    model: text("model"),
    /** 展示用描述。 */
    description: text("description").notNull().default(""),
    /** 队列状态：pending | running | succeeded | failed | cancelled。 */
    state: text("state").notNull().default("pending"),
    /** 开始执行时刻，epoch ms；null = 还没开始。 */
    startTime: integer("start_time"),
    /** 结束时刻，epoch ms；null = 还没结束。 */
    endTime: integer("end_time"),
    /** 租约持有者（worker 实例标识）；null = 没有 worker 在跑。 */
    workerOwner: text("worker_owner"),
    /** worker 心跳时刻，epoch ms；超时后任务可被别的 worker 接管。 */
    workerHeartbeatAt: integer("worker_heartbeat_at"),
    failureReason: text("failure_reason"),
    /** 已重试次数。 */
    retryCount: integer("retry_count").notNull().default(0),
    /** 最大重试次数，默认 2；达到后转 failed。 */
    maxRetries: integer("max_retries").notNull().default(2),
    /** 任务入参 JSON；由任务类型决定形状。 */
    payload: text("payload", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`project` 按项目列任务；`scope` 创建台按 scope 取活跃任务；
  // `state`/`state_created` 供 worker 领任务与看板按状态+时间扫描。
  (t) => [
    index("tasks_project_idx").on(t.projectId),
    index("tasks_scope_idx").on(t.scopeId, t.state, t.createdAt),
    index("tasks_state_idx").on(t.state),
    index("tasks_state_created_idx").on(t.state, t.createdAt),
  ],
);

/**
 * provider 配置行。`userId` 为 null 是系统层（admin 管理、共享兜底），非 null 是该用户
 * 的个人覆盖，对其他用户（含 admin）不可见——与 `requireProject` 同一隔离口径，无旁路。
 * 见 docs/designs/2026-08-20-用户绑定LLM连接隔离.md。
 *
 * `inputValues` 里是连接所需的敏感值（API key、base URL 等），读取路径必须掩码后再返回。
 */
export const providerConfigs = sqliteTable(
  "provider_configs",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull(),
    /** null = 系统层；非 null = 该用户的个人覆盖。 */
    userId: text("user_id").references(() => users.id),
    /** 是否启用；停用后不参与模型解析。 */
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    /** 连接输入值（含密钥）；返回给前端前必须掩码。 */
    inputValues: text("input_values", { mode: "json" })
      .notNull()
      .$type<Record<string, string>>()
      .default({}),
    /** 允许使用的模型名单；空 = 用目录声明的全部模型。 */
    enabledModels: text("enabled_models", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** 并发池覆盖；null → 回退 provider 定义里的默认值。 */
    concurrency: integer("concurrency"),
    /** 每分钟请求上限覆盖；null → 回退定义默认。 */
    rateLimitPerMin: integer("rate_limit_per_min"),
    /** 最近一次连通性测试时刻，epoch ms；null = 从未测。 */
    lastTestAt: integer("last_test_at"),
    /** 最近一次测试结果；null = 从未测。 */
    lastTestOk: integer("last_test_ok", { mode: "boolean" }),
  },
  // 查询路径：`user_unique`/`system_unique` 两条部分唯一索引分别约束个人行（每用户每 provider 一条）
  // 与系统行（每 provider 一条）；`user_idx` 按用户列其连接。
  (t) => [
    uniqueIndex("provider_configs_user_unique")
      .on(t.providerId, t.userId)
      .where(sql`${t.userId} is not null`),
    uniqueIndex("provider_configs_system_unique").on(t.providerId).where(sql`${t.userId} is null`),
    index("provider_configs_user_idx").on(t.userId),
  ],
);

/** 供应商文件引用：把 Data Root 里的文件上传到 provider 后的登记行（去重与过期清理都在这里）。 */
export const providerFileReferences = sqliteTable(
  "provider_file_references",
  {
    id: text("id").primaryKey(),
    /** 本地文件（data ref）。 */
    localRef: text("local_ref").notNull(),
    /** 文件内容摘要；与 byteLength/mediaType 一起参与去重键。 */
    sha256: text("sha256").notNull(),
    /** 字节数，单位 bytes。 */
    byteLength: integer("byte_length").notNull(),
    /** MIME 类型。 */
    mediaType: text("media_type").notNull(),
    /** 展示用文件名；null = 未记录。 */
    filename: text("filename"),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
    /** 用途，默认 inference。 */
    purpose: text("purpose").notNull().default("inference"),
    /** 来源类别，默认 unknown。 */
    sourceKind: text("source_kind").notNull().default("unknown"),
    /** 来源行 id；默认空串。 */
    sourceId: text("source_id").notNull().default(""),
    /**
     * 是哪个 `provider_configs` 行的凭证创建了这个引用：一个用户名下上传的文件
     * 在另一个用户或系统层下无效。老库迁移来的行为 NULL —— 视为「归属未知」，
     * 绝不跨归属复用。
     */
    configId: text("config_id").references(() => providerConfigs.id),
    /** provider 侧引用信息（JSON）；null = 尚未上传成功。 */
    providerReference: text("provider_reference", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    /** 上传状态：uploading | ready | failed。 */
    state: text("state").notNull().default("uploading"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 最近一次校验时刻，epoch ms；null = 未校验。 */
    lastVerifiedAt: integer("last_verified_at"),
    /** provider 侧过期时刻，epoch ms；null = 不自动过期。 */
    expiresAt: integer("expires_at"),
  },
  // 查询路径：`key_unique` 上传前去重（同内容同归属只传一次）；`state` 扫待清理/待重传；`local` 按本地文件反查引用。
  (t) => [
    uniqueIndex("provider_file_refs_key_unique").on(
      t.sha256,
      t.byteLength,
      t.mediaType,
      t.providerId,
      t.modelName,
      t.purpose,
      t.sourceKind,
      t.sourceId,
      t.configId,
    ),
    index("provider_file_refs_state_idx").on(t.state),
    index("provider_file_refs_local_idx").on(t.localRef),
  ],
);

/** 供应商技能引用：技能包上传到 provider 后的登记行，去重口径与文件引用一致。 */
export const providerSkillReferences = sqliteTable(
  "provider_skill_references",
  {
    id: text("id").primaryKey(),
    skillName: text("skill_name").notNull(),
    /** 技能包内容 MD5；内容变了要重新上传。 */
    skillMd5: text("skill_md5").notNull(),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
    /** 归属口径同 `providerFileReferences.configId`。 */
    configId: text("config_id").references(() => providerConfigs.id),
    /** provider 侧引用信息；null = 尚未上传成功。 */
    providerReference: text("provider_reference", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    /** 上传状态：uploading | ready | failed。 */
    state: text("state").notNull().default("uploading"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 最近一次校验时刻，epoch ms。 */
    lastVerifiedAt: integer("last_verified_at"),
    /** provider 侧过期时刻，epoch ms；null = 不自动过期。 */
    expiresAt: integer("expires_at"),
  },
  // 查询路径：`key_unique` 上传前去重；`state` 扫待重传；`skill` 按技能名列出各 provider 的引用。
  (t) => [
    uniqueIndex("provider_skill_refs_key_unique").on(
      t.skillName,
      t.skillMd5,
      t.providerId,
      t.modelName,
      t.configId,
    ),
    index("provider_skill_refs_state_idx").on(t.state),
    index("provider_skill_refs_skill_idx").on(t.skillName),
  ],
);

/**
 * 模型绑定：`projectId` 为 null 是全局默认行，非 null 是项目覆盖。
 *
 * 模型解析是两层（项目 → 全局），再往外的个人层由 `provider_configs` 决定，
 * 不要再往这里加第三层（docs/fixlog/20260622-模型解析折叠为单一全局默认.md）。
 */
export const modelBindings = sqliteTable(
  "model_bindings",
  {
    id: text("id").primaryKey(),
    /** null = 全局绑定；非 null = 该项目的覆盖。 */
    projectId: text("project_id"),
    /** 模态：text | image | video | tts。 */
    kind: text("kind").notNull(),
    /** 槽位名，与 kind 一起定位一条绑定。 */
    slot: text("slot").notNull(),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
  },
  // 查询路径：按 (projectId, kind, slot) 取绑定；projectId 为 null 即全局行。
  (t) => [uniqueIndex("bindings_unique").on(t.projectId, t.kind, t.slot)],
);

/** 导演风格：一段可拼进提示词的风格片段集合；`projectId` 为 null 时为内置/全局风格。 */
export const directorStyles = sqliteTable("director_styles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** null = 内置风格（所有项目可用）；非 null = 该项目自有。 */
  projectId: text("project_id"),
  artStyle: text("art_style").notNull().default(""),
  cameraLanguage: text("camera_language").notNull().default(""),
  colorRules: text("color_rules").notNull().default(""),
  lineArt: text("line_art").notNull().default(""),
  storyboardDensity: text("storyboard_density").notNull().default(""),
  lighting: text("lighting").notNull().default(""),
  pacing: text("pacing").notNull().default(""),
  performanceRules: text("performance_rules").notNull().default(""),
  /** 直接拼进提示词的风格片段。 */
  promptFragment: text("prompt_fragment").notNull().default(""),
});

/** 题材策略：`genre` 唯一，改编策略/节奏/钩子模式/受众说明供提示词与大纲使用。 */
export const genreStrategies = sqliteTable("genre_strategies", {
  id: text("id").primaryKey(),
  /** 题材标识，全库唯一。 */
  genre: text("genre").notNull().unique(),
  displayName: text("display_name").notNull(),
  adaptationStrategy: text("adaptation_strategy").notNull().default(""),
  narrativePacing: text("narrative_pacing").notNull().default(""),
  hookPatterns: text("hook_patterns").notNull().default(""),
  audienceNotes: text("audience_notes").notNull().default(""),
});

// ── 创作者记忆、版本与评审 ────────────────────────────────────────────────────────────

/** 项目创作记忆：创作决策与设定沉淀，`kind=decision` 的行由人工确认后写入。 */
export const creativeMemory = sqliteTable(
  "creative_memory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 记忆类别（decision 等）。 */
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    /** 稳定的用户可见键，用于把冲突的决策展示出来而不是直接覆盖。 */
    decisionKey: text("decision_key"),
    /** 来源会话 / 轮次 / 候选指纹；只有人工确认的决策记忆才有值。 */
    sourceSessionId: text("source_session_id"),
    sourceTurnId: text("source_turn_id"),
    candidateFingerprint: text("candidate_fingerprint"),
    /** 人工确认时刻，epoch ms；null = 未确认。 */
    confirmedAt: integer("confirmed_at"),
    /** 确认人标识。 */
    confirmedBy: text("confirmed_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列记忆；按 decision_key 查冲突决策；按候选指纹回溯来源候选。
  (t) => [
    index("memory_project_idx").on(t.projectId),
    index("memory_decision_key_idx").on(t.projectId, t.kind, t.decisionKey),
    index("memory_candidate_fingerprint_idx").on(t.projectId, t.candidateFingerprint),
  ],
);

/**
 * 版本快照：任意对象的历次内容快照。
 *
 * 调用方负责版本号单调递增——库层只有查询索引，没有 (objectKind, objectId, version)
 * 的唯一约束。
 */
export const versionSnapshots = sqliteTable(
  "version_snapshots",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 对象类别（如 script_episode、storyboard）。 */
    objectKind: text("object_kind").notNull(),
    /** 对象 id（多态，无外键）。 */
    objectId: text("object_id").notNull(),
    /** 版本号，由调用方递增。 */
    version: integer("version").notNull(),
    /** 快照内容（JSON 文本）。 */
    snapshot: text("snapshot").notNull(),
    /** 保存备注。 */
    note: text("note").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按 (项目, 对象类别, 对象 id) 取该对象的全部版本。
  (t) => [index("versions_object_idx").on(t.projectId, t.objectKind, t.objectId)],
);

/**
 * 集级制作聚合的单调 CAS 头：历史载荷留在 versionSnapshots，这张表只管当前修订号，
 * 用来拒绝过期写入（compare-and-swap）。
 */
export const episodeRevisionHeads = sqliteTable(
  "episode_revision_heads",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    episodeId: text("episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    /** 当前修订号，从 0 起；每次提交 +1。 */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：一集一个头（唯一）；另按项目清理。
  (t) => [
    uniqueIndex("episode_revision_heads_episode_unique").on(t.projectId, t.episodeId),
    index("episode_revision_heads_project_idx").on(t.projectId),
  ],
);

/**
 * 一条异步评审批注。目标是多态的（storyboard | video_track），写库前由评审命令 owner 校验。
 */
export const reviewAnnotations = sqliteTable(
  "review_annotations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 目标类别：storyboard | video_track。 */
    targetKind: text("target_kind").notNull(),
    /** 目标行 id（多态）。 */
    targetId: text("target_id").notNull(),
    /** 批注正文。 */
    body: text("body").notNull(),
    /** 批注状态：open | resolved。 */
    status: text("status").notNull().default("open"),
    /** 处理人标识。 */
    actor: text("actor").notNull(),
    /** 来源（用户/Agent 等）。 */
    source: text("source").notNull(),
    /** 批注时的对象版本号；null = 未记录，无法判断是否过期。 */
    snapshotVersion: integer("snapshot_version"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：批注列表按项目 + 状态 + 时间；按目标反查某对象的批注。
  (t) => [
    index("review_annotations_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("review_annotations_target_idx").on(t.projectId, t.targetKind, t.targetId),
  ],
);

// ── Agent 会话、决策与审批 ─────────────────────────────────────────────────────────

/**
 * 项目 Agent 会话。
 *
 * `messages` 是发给 provider 的历史，`transcript` 是界面展示用的历史（含待确认问题与轮次状态），
 * 两者刻意分开：改展示不影响下一轮请求。
 * `systemPrompt` 在会话创建时冻结，之后不得改写（见 agent 模块的冻结提示词契约）。
 */
export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 本会话冻结的 system prompt——创建后永不改写。 */
    systemPrompt: text("system_prompt").notNull(),
    /** provider 视角的消息数组 JSON。 */
    messages: text("messages", { mode: "json" }).notNull().$type<unknown[]>().default([]),
    /** 展示视角的会话记录（版本 + 消息 + 待确认问题 + 当前轮次 + 修订号）。 */
    transcript: text("transcript", { mode: "json" }).notNull().$type<unknown>().default({
      version: 1,
      messages: [],
      pendingUserQuestion: null,
      turn: null,
      revision: 0,
    }),
    /** 归档的压缩块 [{ path, topics, createdAt }]；正文落在 Data Root 的归档文件里。 */
    chunks: text("chunks", { mode: "json" })
      .notNull()
      .$type<{ path: string; topics: string; createdAt: number }[]>()
      .default([]),
    model: text("model").notNull(),
    title: text("title").notNull().default(""),
    /** 0 = 未删除；非 0 为删除时刻（epoch ms）。 */
    deletedAt: integer("deleted_at").notNull().default(0),
    /** 最近一条消息时刻，epoch ms；为 0 表示还没有消息。 */
    lastMessageAt: integer("last_message_at").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列会话。
  (t) => [index("sessions_project_idx").on(t.projectId)],
);

/**
 * 只在轮次完成并落库后才抽取的「暂定决策」。
 *
 * 确认是另一条人工命令：它写入 `creative_memory(kind=decision)` 行并带上来源列。
 */
export const agentDecisionCandidates = sqliteTable(
  "agent_decision_candidates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    /** 内容指纹，参与幂等键。 */
    fingerprint: text("fingerprint").notNull(),
    /** 稳定决策键，用于识别冲突决策。 */
    decisionKey: text("decision_key").notNull(),
    title: text("title").notNull().default(""),
    content: text("content").notNull(),
    /** 候选状态：provisional | confirmed | rejected。 */
    status: text("status").notNull().default("provisional"),
    /** 确认后指向写入的记忆行；记忆删除时置 null。 */
    confirmedMemoryId: text("confirmed_memory_id").references(() => creativeMemory.id, {
      onDelete: "set null",
    }),
    /** 确认时刻，epoch ms；null = 未确认。 */
    confirmedAt: integer("confirmed_at"),
    /** 确认人标识。 */
    confirmedBy: text("confirmed_by"),
    /** 拒绝时刻，epoch ms；null = 未拒绝。 */
    rejectedAt: integer("rejected_at"),
    /** 拒绝人标识。 */
    rejectedBy: text("rejected_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：同一轮次同一指纹只落一行（幂等键）；按项目 + 状态列待处理；按会话取候选。
  (t) => [
    uniqueIndex("agent_decision_candidate_idempotency_unique").on(
      t.projectId,
      t.sessionId,
      t.turnId,
      t.fingerprint,
    ),
    index("agent_decision_candidates_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("agent_decision_candidates_session_idx").on(t.sessionId, t.createdAt),
    check(
      "agent_decision_candidates_status_check",
      sql`${t.status} IN ('provisional','confirmed','rejected')`,
    ),
  ],
);

/** 钉住的上下文：独立于最近消息的压缩生命周期，被钉的消息不会被压缩掉。 */
export const agentContextPins = sqliteTable(
  "agent_context_pins",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    /** 空串 = 项目/会话作用域；否则是剧集作用域 id。 */
    episodeId: text("episode_id").notNull().default(""),
    messageId: text("message_id").notNull(),
    /** 是否启用；停用的钉不再进上下文但保留内容。 */
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** 钉在上下文里的顺序，从 0 起。 */
    order: integer("ord").notNull().default(0),
    /** 钉住时的消息快照。 */
    snapshot: text("snapshot").notNull(),
    /** 快照内容哈希，用于判断原文是否已变。 */
    contentHash: text("content_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：同作用域同消息只钉一次；召回时按 (项目, 会话, 剧集, 启用, 顺序) 取列表。
  (t) => [
    uniqueIndex("agent_context_pins_scope_message_unique").on(
      t.projectId,
      t.sessionId,
      t.episodeId,
      t.messageId,
    ),
    index("agent_context_pins_recall_idx").on(
      t.projectId,
      t.sessionId,
      t.episodeId,
      t.enabled,
      t.order,
    ),
    check("agent_context_pins_enabled_check", sql`${t.enabled} IN (0,1)`),
    check("agent_context_pins_order_check", sql`${t.order} >= 0`),
  ],
);

/**
 * 高风险工具审批的 append-only 凭证事件。
 *
 * 状态聚合在 `approvalEvents.ts`（判定口径在那边）；这里的 CHECK 是 DB 层枚举守卫，
 * 与 zod 枚举保持一致——只写进 baseline 才能让压平后的迁移保住约束。
 */
export const approvalEvents = sqliteTable(
  "approval_events",
  {
    id: text("id").primaryKey(),
    /** 一次审批请求的 id，聚合按它分组。 */
    requestId: text("request_id").notNull(),
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    /** 工具入参的哈希（不存原文）。 */
    toolArgsHash: text("tool_args_hash").notNull(),
    /** 事件状态：requested | approved | denied | expired | invalidated。 */
    status: text("status").notNull(),
    /** 审批截止时刻，epoch ms；过期的 approved 不算授权。 */
    expiresAt: integer("expires_at").notNull(),
    /** 生成签名所用的策略版本。 */
    policyVersion: text("policy_version").notNull(),
    /** 事件签名；与 (requestId, status) 组成幂等键。 */
    signature: text("signature").notNull(),
    /** 事件来源：system | user | policy。 */
    actor: text("actor").notNull(),
    /** 说明/错误码；null = 无。 */
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`idempotency` 防同状态重复落行；`request` 按请求聚合；
  // `tool_call` 反查某次工具调用的审批；`status` 扫待处理/已过期。
  (t) => [
    uniqueIndex("approval_events_idempotency_unique").on(t.requestId, t.status, t.signature),
    index("approval_events_request_idx").on(t.requestId, t.createdAt),
    index("approval_events_tool_call_idx").on(t.projectId, t.sessionId, t.turnId, t.toolCallId),
    index("approval_events_status_idx").on(t.status),
    // DB 层枚举守卫（与 app 的 zod 枚举对应）。写在 schema 里才能让单一 baseline 保住约束——
    // 此前约束只存在于迁移 0017。
    check(
      "approval_events_status_check",
      sql`${t.status} IN ('requested','approved','denied','expired','invalidated')`,
    ),
    check("approval_events_actor_check", sql`${t.actor} IN ('system','user','policy')`),
  ],
);

/**
 * Agent 排队输入：用户在回合进行中发出、尚未交给 Agent 的纯文字原话。
 *
 * 不放进 `agent_sessions` 的 JSON 列：回合运行期间整列覆盖写会冲掉入队写入。
 * 「取出」是单条删除并返回，调用方拿到的行即已不在队列。
 */
export const agentQueuedInputs = sqliteTable(
  "agent_queued_inputs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    /** 会话内单调递增，决定发送顺序。 */
    seq: integer("seq").notNull(),
    /** 1～16,000 字符。 */
    text: text("text").notNull(),
    /** 1 = 已标为引导。 */
    steer: integer("steer").notNull().default(0),
    /** 入队时解析出的认证用户；续跑回合以它为身份，不来自请求体。 */
    actorId: text("actor_id").notNull(),
    /** 入队时的模型覆盖（`provider::model`）；null = 默认模型。 */
    model: text("model"),
    effort: text("effort"),
    /** 入队时的界面上下文 JSON；null = 无。 */
    context: text("context"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按会话按序取（唯一）。
  (t) => [
    uniqueIndex("agent_queued_inputs_session_seq_unique").on(t.sessionId, t.seq),
    check("agent_queued_inputs_steer_check", sql`${t.steer} IN (0,1)`),
  ],
);

// ── 技能、场景与用量───────────────────────────────────────────────────────────────

/** 技能注册表：文件库 + 用户目录的启停与版本登记（name 唯一）。 */
export const skillRegistry = sqliteTable("skill_registry", {
  id: text("id").primaryKey(),
  /** 技能名，全局唯一。 */
  name: text("name").notNull().unique(),
  description: text("description").notNull().default(""),
  /** 技能目录的宿主路径。 */
  path: text("path").notNull(),
  /** 技能包内容摘要；变化说明技能被改动。 */
  md5: text("md5").notNull().default(""),
  /** 是否参与模型可调用技能索引。 */
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** 注册表记录的技能版本。 */
  version: integer("version").notNull().default(1),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * admin 配置的场景组合。行按 id 遮蔽代码内置场景（与用户技能遮蔽内置库同一模式）：
 * 删除行即把内置场景恢复成代码默认。`id` 就是 `projects.projectType` 里存的值。
 */
export const scenarioConfigs = sqliteTable("scenario_configs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  icon: text("icon").notNull().default("boxes"),
  /** 放出开关——只影响项目创建入口的可见性。 */
  published: integer("published", { mode: "boolean" }).notNull().default(false),
  /** 进入场景时的首个 stage id；null = 用默认入口。 */
  entryStageId: text("entry_stage_id"),
  /** JSON: { id, panel }[]，引用 stage 能力目录。 */
  stages: text("stages", { mode: "json" }).notNull().$type<{ id: string; panel: boolean }[]>(),
  /** JSON: 该场景注入的技能名；空数组 = 全部启用的技能。 */
  skills: text("skills", { mode: "json" }).notNull().$type<string[]>(),
  rolePrompt: text("role_prompt"),
  objectGraph: text("object_graph", { mode: "json" })
    .notNull()
    .$type<ScenarioObjectGraph>()
    .default({ objects: [], relations: [] }),
  stageGraph: text("stage_graph", { mode: "json" })
    .notNull()
    .$type<ScenarioStageGraph>()
    .default({ nodes: [], edges: [] }),
  capabilityBindings: text("capability_bindings", { mode: "json" })
    .notNull()
    .$type<ScenarioCapabilityBinding[]>()
    .default([]),
  reviewGates: text("review_gates", { mode: "json" })
    .notNull()
    .$type<ScenarioReviewGate[]>()
    .default([]),
  /** JSON: 场景自定义的对象能力。 */
  customObjects: text("custom_objects", { mode: "json" })
    .notNull()
    .$type<CreativeObjectCapability[]>()
    .default([]),
  /** 继承：本场景扩展的基础场景 id；null = 不继承。 */
  extends: text("extends"),
  /** JSON: 参数化场景定义。 */
  parameters: text("parameters", { mode: "json" })
    .notNull()
    .$type<ScenarioParameter[]>()
    .default([]),
  /** JSON: 本场景依赖的 provider 类别。 */
  requiredProviders: text("required_providers", { mode: "json" })
    .notNull()
    .$type<string[]>()
    .default([]),
  updatedAt: integer("updated_at").notNull(),
});

/** 模型调用用量记录（账务可见性用；与积分账本是两套独立度量）。 */
export const usageRecords = sqliteTable(
  "usage_records",
  {
    id: text("id").primaryKey(),
    /** null = 未绑定项目的调用（全局/系统作用域）。 */
    projectId: text("project_id"),
    /** 触发来源：agent_chat | task:<type> | provider_test | … */
    source: text("source").notNull().default(""),
    /** 服务类别：text | image | video | tts | other。 */
    serviceKind: text("service_kind").notNull().default("text"),
    providerId: text("provider_id").notNull().default(""),
    model: text("model").notNull().default(""),
    /** 归一的执行用途，如 agent_turn、structured_generation。 */
    purpose: text("purpose").notNull().default(""),
    /** 单次输出上限，单位 token；0 = 未设置。 */
    maxOutputTokens: integer("max_output_tokens").notNull().default(0),
    /** 超时，单位 ms；0 = 未设置。 */
    timeoutMs: integer("timeout_ms").notNull().default(0),
    finishReason: text("finish_reason"),
    errorCode: text("error_code"),
    /** 提示 token 数。 */
    promptTokens: integer("prompt_tokens").notNull().default(0),
    /** 输出 token 数。 */
    completionTokens: integer("completion_tokens").notNull().default(0),
    /** 缓存读取 token 数。 */
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    /** 缓存写入 token 数。 */
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /** provider 为本次请求报告了缓存读取 token 时为 true。 */
    cacheHit: integer("cache_hit", { mode: "boolean" }).notNull().default(false),
    /** 非 token 计量单位（图片张数、视频秒数、TTS 字符数）。 */
    units: real("units").notNull().default(0),
    /** 成本，单位 USD。 */
    costUsd: real("cost_usd").notNull().default(0),
    /** 成本来源：price（来自已知价目表）| unknown。 */
    costSource: text("cost_source").notNull().default("unknown"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`project` 按项目汇总量；`created` 按时间做周期统计；`kind` 按模态统计。
  (t) => [
    index("usage_project_idx").on(t.projectId),
    index("usage_created_idx").on(t.createdAt),
    index("usage_kind_idx").on(t.serviceKind),
  ],
);

/** ComfyUI 工作流文件登记（`json` 是上传/导入的图本体，不在此处改）。 */
export const comfyApiFiles = sqliteTable("comfy_api_files", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** 工作流类别：image | video | audio。 */
  kind: text("kind").notNull(),
  /** 工作流 JSON 原文。 */
  json: text("json").notNull(),
  /** 后台适配生命周期：adapting | ready | failed。 */
  status: text("status").notNull().default("ready"),
  errorReason: text("error_reason"),
  /** 适配技能产出的能力/映射摘要（JSON）；null = 还没适配。 */
  meta: text("meta"),
  createdAt: integer("created_at").notNull(),
});

/**
 * 技能路由矩阵行 — admin 配置行按 id 遮蔽代码内置行（同 `scenario_configs` 模式：
 * 删除覆盖行 = 重置内置）。条件列 null = 该维度不参与本行匹配；每个 slot 的
 * 维度组合与访问顺序由 apps/web skillRouting/slots.ts 唯一定义。
 */
export const skillRoutes = sqliteTable("skill_routes", {
  id: text("id").primaryKey(),
  slot: text("slot").notNull(),
  projectType: text("project_type"),
  targetKind: text("target_kind"),
  artStyle: text("art_style"),
  genre: text("genre"),
  modelRef: text("model_ref"),
  skillName: text("skill_name").notNull(),
  sectionKey: text("section_key"),
  /** 优先级，大者先命中。 */
  priority: integer("priority").notNull().default(0),
  /** 是否启用该行。 */
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

// ── 统一生产运行 ─────────────────────────────────────────────────────────────────

// contracts.md RUN：所有新托管创作的场景中立运行记录。方案留在 workspaces / version_snapshots；
// 任务租约留在 tasks；媒体本体留在资产/候选存储。
// Owner：E 命令（productionRunCommands.ts）。表在 A-04 冻结——后续结构改动要回设计。

/** 一次生产委托。planId + planRevision 是不可变引用。 */
export const productionRuns = sqliteTable(
  "production_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** 场景：comic_drama | game_promo | ad_series。 */
    scenario: text("scenario").notNull(),
    planId: text("plan_id").notNull(),
    /** 本 run 启动时依据的方案修订；之后永不改。 */
    planRevision: integer("plan_revision").notNull(),
    /** 载荷结构版本，用于解释历史行。 */
    schemaVersion: integer("schema_version").notNull().default(1),
    /** run 行的乐观锁修订号，命令按它做 CAS。 */
    revision: integer("revision").notNull().default(0),
    /** 运行状态：planning | running | paused | completed | cancelled | blocked。 */
    status: text("status").notNull().default("planning"),
    /** 执行模式：auto | preview | interactive。 */
    executionMode: text("execution_mode").notNull().default("auto"),
    /** 期望产出的交付物类型列表。 */
    expectedDeliverables: text("expected_deliverables", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** 最近一次控制请求（暂停/恢复/取消）及其操作者与原因。 */
    controlIntent: text("control_intent", { mode: "json" }).$type<{
      action: string;
      reason?: string;
      actor: string;
      atMs: number;
    }>(),
    blockedReason: text("blocked_reason"),
    /** 启动幂等：同 requestId + requestHash 重放同一个 run。 */
    requestId: text("request_id").notNull(),
    requestHash: text("request_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：`request_unique` 启动幂等；`project` 列项目 run；`status` 按状态 + 时间扫活跃/待处理。
  (t) => [
    uniqueIndex("production_runs_request_unique").on(t.projectId, t.requestId, t.requestHash),
    index("production_runs_project_idx").on(t.projectId),
    index("production_runs_status_idx").on(t.status, t.updatedAt),
  ],
);

/** 一个 run 的逻辑操作；同 operationKey 的不同 attempt 共享它，任务行不共享。 */
export const productionOperations = sqliteTable(
  "production_operations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    /** 操作键，同一 run 内标识一个逻辑操作。 */
    operationKey: text("operation_key").notNull(),
    /** 第几次尝试，从 1 起。 */
    attempt: integer("attempt").notNull().default(1),
    /** 输入指纹；输入变了要新开 attempt。 */
    inputHash: text("input_hash").notNull(),
    /** 操作状态：registered | queued | running | succeeded | failed | exhausted。 */
    state: text("state").notNull().default("registered"),
    /** 冻结的请求引用（generation snapshot id）；null = 还没编译。 */
    snapshotRef: text("snapshot_ref"),
    /** 执行本次尝试的同项目任务行（应用层关联，非外键）。 */
    taskId: text("task_id"),
    /** 远端 provider 任务句柄，用于恢复。 */
    remoteHandle: text("remote_handle"),
    /** 本次尝试产出的交付物/候选 id 列表（JSON）。 */
    outputRefs: text("output_refs", { mode: "json" }).notNull().$type<string[]>().default([]),
    /**
     * 非 null 表示该操作产出原生音画合一输出：值为 "audio_video"（H3/Seedance 的音轨在视频流里）；
     * NULL 表示老式操作，视频与音频分开产出（TTS + 口型）。
     */
    nativeOutputKind: text("native_output_kind"),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：`attempt_unique` 同操作同尝试唯一；`project` 列出项目操作；
  // `state` 按 run 取进行中操作；`native` 统计原生音画操作。
  (t) => [
    uniqueIndex("production_operations_attempt_unique").on(t.runId, t.operationKey, t.attempt),
    index("production_operations_project_idx").on(t.projectId),
    index("production_operations_state_idx").on(t.runId, t.state),
    index("production_operations_native_idx").on(t.runId, t.nativeOutputKind),
  ],
);

/**
 * append-only 的 run 事实，投递标记与正文分离：`dispatchedAt` 是可变的投递状态，
 * `payload` 列不可变。
 */
export const productionEvents = sqliteTable(
  "production_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    /** run 内自增序号，从 1 起；runId+seq 唯一。 */
    seq: integer("seq").notNull(),
    /** 事件类型。 */
    type: text("type").notNull(),
    /** 事件所属的操作键（操作级事件才有）。 */
    operationId: text("operation_id"),
    /** payload 的结构版本，用于解释历史事件。 */
    payloadSchemaVersion: integer("payload_schema_version").notNull().default(1),
    payload: text("payload", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    actor: text("actor"),
    /** 命令幂等：同 requestId + requestHash 不会重复追加。 */
    requestId: text("request_id"),
    requestHash: text("request_hash"),
    /** 投递消费标记——不属于不可变事实正文。 */
    dispatchedAt: integer("dispatched_at"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`seq_unique` run 内序号唯一；`request_unique` 命令幂等；
  // `outbox` 扫未投递事件（投递时间 + run）。
  (t) => [
    uniqueIndex("production_events_seq_unique").on(t.runId, t.seq),
    uniqueIndex("production_events_request_unique").on(t.runId, t.requestId, t.requestHash),
    index("production_events_outbox_idx").on(t.dispatchedAt, t.runId),
  ],
);

/**
 * append-only 预算凭证。纠错引用被调整的凭证（`reversalOf` → `eventKey`）；
 * 金额永不原地修改。金额未知时置 `amountUnknown = 1` 并让 `amountMinor` 为 NULL ——
 * 未知不等于 0。
 */
export const productionBudgetEvents = sqliteTable(
  "production_budget_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    /** 所属操作键；null = 非操作级凭证。 */
    operationKey: text("operation_key"),
    /** 第几次尝试；null = 非尝试级。 */
    attempt: integer("attempt"),
    /** 凭证类型：authorization | reservation | actual | release | correction。 */
    type: text("type").notNull(),
    /** 币种。 */
    currency: text("currency").notNull(),
    /** 金额，单位最小货币单位（如分）；null = 未知（见 amountUnknown）。 */
    amountMinor: integer("amount_minor"),
    /** 金额是否未知；true 时 amountMinor 必为 null。 */
    amountUnknown: integer("amount_unknown", { mode: "boolean" }).notNull().default(false),
    /** 报价版本。 */
    quoteVersion: text("quote_version"),
    /** 来源标识（如 generation attempt id）。 */
    sourceId: text("source_id"),
    /** 幂等键，唯一。 */
    eventKey: text("event_key").notNull().unique(),
    /** 被本凭证纠正的凭证 eventKey；null = 非纠错。 */
    reversalOf: text("reversal_of"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：按 run 汇总预算。
  (t) => [index("production_budget_events_run_idx").on(t.runId)],
);

// ── 模型工作流节点 ────────────────────────────────────────────────────────────────

// ON（2026-09-07 新增）：存生产运行系统（production_runs / production_operations）执行的
// 工作流与操作节点定义。Owner：E 命令（operationCommands.ts）。
// 见 docs/designs/2026-09-07-模型工作流节点架构设计.md。

/** 工作流定义容器。 */
export const workflowDefinitions = sqliteTable(
  "workflow_definitions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    label: text("label").notNull().default(""),
    description: text("description").notNull().default(""),
    /** 当前修订号，每次保存 +1。 */
    revision: integer("revision").notNull().default(0),
    /** 工作流状态：draft | valid | stale | archived。 */
    state: text("state").notNull().default("draft"),
    /** 子操作未指定绑定时的默认绑定（JSON）；null = 无默认。 */
    defaultBinding: text("default_binding", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    /** 预算：{ hardCapMinor, currency }。 */
    budget: text("budget", { mode: "json" }).$type<Record<string, unknown>>().default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  // 查询路径：按项目列出工作流。
  (t) => [index("workflow_definitions_project_idx").on(t.projectId)],
);

/** 操作节点定义的一次修订快照。 */
export const operationNodeRevisions = sqliteTable(
  "operation_node_revisions",
  {
    id: text("id").primaryKey(),
    /** 逻辑操作节点 id，跨修订稳定。 */
    operationId: text("operation_id").notNull(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflowDefinitions.id),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    revision: integer("revision").notNull(),
    /** 节点类别。 */
    category: text("category").notNull(),
    /** 节点类型；null = 未指定。 */
    kind: text("kind"),
    label: text("label").notNull().default(""),
    description: text("description").notNull().default(""),
    /** 端口 JSON 数组：[{ portId, direction, mediaType, cardinality, required }]。 */
    ports: text("ports", { mode: "json" }).notNull().$type<unknown[]>().default([]),
    /** 节点耗尽前允许的最大尝试次数。 */
    maxAttempts: integer("max_attempts").notNull().default(3),
    /** true = 只为既有图保留的 TTS/口型节点。 */
    legacyOnly: integer("legacy_only", { mode: "boolean" }).notNull().default(false),
    /** 条件激活表达式（JSON）；null = 无条件。 */
    when: text("when_condition", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    /** draft 等节点状态。 */
    state: text("state").notNull().default("draft"),
    /** 修订时的执行绑定快照（JSON）；null = 无绑定。 */
    bindingSnapshot: text("binding_snapshot", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    /** 提示词修订 id 快照；null = 无提示词。 */
    promptRevisionId: text("prompt_revision_id"),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`workflow_op_rev` 同工作流同操作同修订唯一；`project` 清理；`workflow` 取某工作流的全部节点。
  (t) => [
    uniqueIndex("op_node_revisions_workflow_op_rev_unique").on(
      t.workflowId,
      t.operationId,
      t.revision,
    ),
    index("op_node_revisions_project_idx").on(t.projectId),
    index("op_node_revisions_workflow_idx").on(t.workflowId),
  ],
);

/** 工作流定义里的节点间连线。 */
export const operationEdges = sqliteTable(
  "operation_edges",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflowDefinitions.id),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    /** 连线类型：contains | data | depends_on | review_required | reference | layout。 */
    type: text("type").notNull(),
    sourceNodeId: text("source_node_id").notNull(),
    sourcePortId: text("source_port_id"),
    targetNodeId: text("target_node_id").notNull(),
    targetPortId: text("target_port_id"),
    /** 可选条件 JSON；null = 无条件。 */
    condition: text("condition", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    label: text("label").notNull().default(""),
    /** 同层连线的展示顺序。 */
    ordinal: integer("ordinal").notNull().default(0),
    /** 连线所属的图修订号。 */
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：`project` 清理；`source`/`target` 按节点查上下游连线。
  (t) => [
    index("operation_edges_project_idx").on(t.projectId),
    index("operation_edges_source_idx").on(t.sourceNodeId),
    index("operation_edges_target_idx").on(t.targetNodeId),
  ],
);

/** 工作流定义命令的持久幂等凭据，按项目隔离。 */
export const operationCommandReceipts = sqliteTable(
  "operation_command_receipts",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    requestId: text("request_id").notNull(),
    /** 命令名。 */
    command: text("command").notNull(),
    /** 请求体指纹；同键异体视为冲突。 */
    requestHash: text("request_hash").notNull(),
    /** 首次执行的返回值，重放时原样返回。 */
    result: text("result", { mode: "json" }).notNull().$type<unknown>(),
    createdAt: integer("created_at").notNull(),
  },
  // 查询路径：项目内按 requestId 查已执行命令（幂等重放）。
  (t) => [uniqueIndex("operation_command_receipts_request_unique").on(t.projectId, t.requestId)],
);

// ── 音色库与音效素材库 ───────────────────────────────────────────────────────────────

/**
 * 项目音色库：一条 profile 是项目内可复用的一个音色（预设 / 文本设计 / 上传样本）。
 *
 * `ready` 由锚点音频（媒体版本）加逐字转写决定；声音字节只经媒体版本持有，这里不存路径。
 * 授权声明与来源类型联动，规则同 shared `voiceProfileRuleViolation`。
 */
export const voiceProfiles = sqliteTable(
  "voice_profiles",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    /** preset | designed | uploaded。 */
    sourceKind: text("source_kind").notNull(),
    /** draft（试听中）| ready（锚点已定）| retired（停用，保留供交付审计）。 */
    state: text("state").notNull().default("draft"),
    /** 锚点音频的媒体版本；`ready` 必须非空。 */
    anchorMediaVersionId: text("anchor_media_version_id").references(() => mediaAssetVersions.id, {
      onDelete: "restrict",
    }),
    /** 锚点逐字转写（克隆合成的 ref_text）。 */
    anchorTranscript: text("anchor_transcript").notNull().default(""),
    language: text("language").notNull().default(""),
    gender: text("gender").notNull().default(""),
    ageHint: text("age_hint").notNull().default(""),
    styleHint: text("style_hint").notNull().default(""),
    /** `designed` 才有：生成锚点用的音色描述文本。 */
    designInstructions: text("design_instructions"),
    /** 产出锚点的 TTS 模型。 */
    sourceTtsModel: text("source_tts_model"),
    /** `preset` 时为预设音色 id（如 vivian）。 */
    sourceVoiceId: text("source_voice_id"),
    /** 授权声明：合成为 synthetic，上传样本为 own_voice / authorized_speaker。 */
    consent: text("consent", { mode: "json" }).notNull().$type<VoiceProfileConsent>(),
    /** 锚点校验结果（时长 ms、响度 LUFS、真峰值 dBTP、首部静音 ms、采样率 Hz）。 */
    qa: text("qa", { mode: "json" }).$type<VoiceProfileQa>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：项目内按状态列音色。
    index("voice_profiles_project_state_idx").on(t.projectId, t.state),
    // 同一项目里每个预设音色只建一条，「准备角色音色」可安全重放。
    uniqueIndex("voice_profiles_project_preset_unique")
      .on(t.projectId, t.sourceVoiceId)
      .where(sql`${t.sourceKind} = 'preset'`),
    check(
      "voice_profiles_source_kind_check",
      sql`${t.sourceKind} IN ('preset','designed','uploaded')`,
    ),
    check("voice_profiles_state_check", sql`${t.state} IN ('draft','ready','retired')`),
    check(
      "voice_profiles_ready_anchor_check",
      sql`${t.state} <> 'ready' OR ${t.anchorMediaVersionId} IS NOT NULL`,
    ),
    check(
      "voice_profiles_consent_check",
      sql`(${t.sourceKind} = 'uploaded' AND json_extract(${t.consent}, '$.kind') IN ('own_voice','authorized_speaker')) OR (${t.sourceKind} <> 'uploaded' AND json_extract(${t.consent}, '$.kind') = 'synthetic')`,
    ),
    check(
      "voice_profiles_designed_check",
      sql`${t.sourceKind} <> 'designed' OR coalesce(${t.designInstructions}, '') <> ''`,
    ),
    check(
      "voice_profiles_preset_check",
      sql`${t.sourceKind} <> 'preset' OR coalesce(${t.sourceVoiceId}, '') <> ''`,
    ),
  ],
);

/**
 * 项目音效素材库条目（环境床 / 单次音效 / 配乐）。按项目独立，不跨项目共享。
 *
 * 字节经 `media_version_id` 指向 audio 媒体版本；授权只收 own / cc0 / cc_by / commercial_license，
 * `cc_by` 必须有署名。程序合成条目以 (项目, 配方, 配方版本) 幂等，配方升级是新条目。
 */
export const soundLibraryEntries = sqliteTable(
  "sound_library_entries",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    mediaVersionId: text("media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    /** ambient | sfx | music。 */
    layer: text("layer").notNull(),
    /** 分类 id，如 amb.room_tone。 */
    category: text("category").notNull(),
    tags: text("tags", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** 用户上传时的显示名；内置条目用 `titleKey`。 */
    title: text("title").notNull().default(""),
    titleKey: text("title_key"),
    /** 时长，单位 ms。 */
    durationMs: integer("duration_ms"),
    loopable: integer("loopable", { mode: "boolean" }).notNull().default(false),
    /** 循环区间 `[start, end)`，单位 ms。 */
    loopStartMs: integer("loop_start_ms"),
    loopEndMs: integer("loop_end_ms"),
    /** 综合响度，单位 LUFS。 */
    integratedLufs: real("integrated_lufs"),
    /** 真峰值，单位 dBTP。 */
    truePeakDb: real("true_peak_db"),
    /** 采样率，单位 Hz。 */
    sampleRateHz: integer("sample_rate_hz"),
    channels: integer("channels"),
    /** procedural | user_recorded | licensed_upload | local_model。 */
    source: text("source").notNull(),
    recipeId: text("recipe_id"),
    recipeVersion: integer("recipe_version"),
    /** `local_model` 才有：provider、模型文件、seed、prompt。 */
    modelInfo: text("model_info", { mode: "json" }).$type<SoundModelInfo>(),
    license: text("license", { mode: "json" }).notNull().$type<SoundLicense>(),
    /** 入库技术校验：passed | failed。 */
    qaState: text("qa_state").notNull().default("passed"),
    qaReport: text("qa_report", { mode: "json" }).$type<Record<string, unknown>>(),
    /** 人工听审：unreviewed | approved | rejected。 */
    listeningReview: text("listening_review").notNull().default("unreviewed"),
    /** active | retired；停用后不能被新混音选中。 */
    state: text("state").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // 查询路径：项目内按层与类别挑选可用素材。
    index("sound_library_entries_pick_idx").on(t.projectId, t.layer, t.category, t.state),
    // 同一配方同一版本在项目内只登记一条（内置素材安装幂等）。
    uniqueIndex("sound_library_entries_recipe_unique")
      .on(t.projectId, t.recipeId, t.recipeVersion)
      .where(sql`${t.recipeId} IS NOT NULL`),
    check("sound_library_entries_layer_check", sql`${t.layer} IN ('ambient','sfx','music')`),
    check(
      "sound_library_entries_source_check",
      sql`${t.source} IN ('procedural','user_recorded','licensed_upload','local_model')`,
    ),
    check("sound_library_entries_qa_check", sql`${t.qaState} IN ('passed','failed')`),
    check(
      "sound_library_entries_review_check",
      sql`${t.listeningReview} IN ('unreviewed','approved','rejected')`,
    ),
    check("sound_library_entries_state_check", sql`${t.state} IN ('active','retired')`),
    check(
      "sound_library_entries_license_check",
      sql`json_extract(${t.license}, '$.kind') IN ('own','cc0','cc_by','commercial_license') AND (json_extract(${t.license}, '$.kind') <> 'cc_by' OR coalesce(json_extract(${t.license}, '$.attribution'), '') <> '')`,
    ),
  ],
);

/**
 * 项目级素材选择：场景「换一张床」、单集「换一首 / 不要配乐」。
 *
 * 一个目标（种类 + 键 + 类别）一行；`entry_id` 与 `disabled` 互斥：选条目或显式关闭。
 */
export const projectSoundChoices = sqliteTable(
  "project_sound_choices",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** scene_bed（键为场景键）| episode_music（键为剧集 id）。 */
    targetKind: text("target_kind").notNull(),
    targetKey: text("target_key").notNull(),
    /** 场景床的素材类别；配乐为空串。 */
    category: text("category").notNull().default(""),
    entryId: text("entry_id").references(() => soundLibraryEntries.id, { onDelete: "restrict" }),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    // 查询路径：项目内按目标取选择；同一目标只有一行。
    uniqueIndex("project_sound_choices_target_unique").on(
      t.projectId,
      t.targetKind,
      t.targetKey,
      t.category,
    ),
    check(
      "project_sound_choices_kind_check",
      sql`${t.targetKind} IN ('scene_bed','episode_music')`,
    ),
    check(
      "project_sound_choices_choice_check",
      sql`(${t.entryId} IS NULL AND ${t.disabled} = 1) OR (${t.entryId} IS NOT NULL AND ${t.disabled} = 0)`,
    ),
  ],
);
