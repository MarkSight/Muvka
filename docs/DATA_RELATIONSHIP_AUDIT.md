# Data Relationship Audit

This document records the data-relationship investigation performed against the
read-only reference repository and compares it with the current
MarkArtLand implementation. It is intended to guide the next implementation
pass before any schema, agent, or UI changes are made.

## Scope

The investigation covered the full flow after novel import:

1. Novel chapters and chapter events
2. Story skeleton and adaptation strategy
3. Multi-episode script generation
4. Production planning
5. Asset extraction and derived assets
6. Storyboard table and storyboard panel
7. Storyboard image generation
8. Audio or voice binding
9. Video prompt generation, video tracks, candidates, and selected videos


## Permanent Project Definition

MarkArtLand's project model is defined as one complete comic-drama work
package:

```text
Project 1:1 SourceNovel
Project 1:1 SeriesScript
Project 1:N ScriptEpisode
```

Project-level settings, such as style, genre, ratio, quality, and default
models, belong to the project because they define the complete work package.
They should be chosen at project creation and remain editable from settings.

Assets are the only creative objects intended to be reusable across projects or
novels. Reuse must happen through explicit project or episode usage
relationships; an asset should not silently auto-select or own a project.

## Executive Summary

An external reference model uses an episode/script-centered production model:

```text
Project
  -> Script episode
      -> episode production workspace
      -> assets used by this script episode
      -> storyboard rows
          -> visible assets / derived assets
          -> storyboard image
          -> video track group
              -> video prompt
              -> video candidates
              -> selected video
```

MarkArtLand currently has several tables that point in the right direction
(`assets`, `derived_assets`, `storyboards`, `video_tracks`, `video_candidates`,
`audio_bindings`), but the central episode/script entity is missing. As a
result, many production objects are project-scoped or stored as JSON arrays
instead of being attached to a concrete episode script.

The most important mismatch is:

- An external reference model treats script content as `Project 1:N Script`.
- MarkArtLand currently stores script content as one project-level workspace:
  `script_workspaces(kind = "script")`.

The same issue continues downstream:

- External reference production state is scoped to a selected script/episode.
- MarkArtLand production workspaces are currently unique by project and kind.

This explains the observed symptoms:

- The agent can generate several episode scripts in chat, but the UI can only
  display one script workspace.
- The agent can produce adaptation strategy text, but generated XML/Markdown is
  not reliably converted into durable structured project state unless the model
  explicitly calls the generic state-writing tool with the right shape.
- Storyboard, asset, audio, and video relationships cannot be cleanly isolated
  per episode because the episode script layer is absent.

## external reference Baseline

### Top-Level Script Planning

An external reference model stores project-level script planning as one agent work-data row:

- `o_agentWorkData.key = "scriptAgent"`
- `o_agentWorkData.projectId = projectId`
- `o_agentWorkData.data` contains:
  - `storySkeleton`
  - `adaptationStrategy`

The generated final scripts are not stored inside that single work-data object.
They are stored as multiple rows in `o_script`.

Correct relationship:

```text
Project 1:1 Script planning workspace
Project 1:N Script episode
```

Data shape:

- Story skeleton: project-level Markdown text
- Adaptation strategy: project-level Markdown text
- Script episode: one Markdown document per row

### Script Episodes

An external reference model stores generated scripts in `o_script`:

- `id`
- `projectId`
- `name`
- `content`
- `extractState`
- `errorReason`

Each `<scriptItem name="...">...</scriptItem>` result becomes one script row.
This is the correct model for multi-episode output.

Correct relationship:

```text
Project 1:N ScriptEpisode
ScriptEpisode 1:1 script Markdown content
```

### Episode Production Workspace

External reference production state is scoped by `episodesId`, which is the selected
script/episode id:

- `o_agentWorkData.key = "productionAgent"`
- `o_agentWorkData.projectId = projectId`
- `o_agentWorkData.episodesId = scriptId`
- `o_agentWorkData.data` contains the production work data for that episode

Typical production data includes:

- `script`
- `scriptPlan`
- `assets`
- `storyboardTable`
- `storyboard`
- workbench/video data

Correct relationship:

```text
ScriptEpisode 1:1 ProductionWorkspace
```

Data shape:

- Shooting/director plan: Markdown
- Storyboard table: Markdown table
- Storyboard panel: structured rows
- Assets: structured rows
- Video workbench: structured rows

### Asset Extraction

external reference extracts assets from one or more script episodes and stores base assets
at project scope, deduplicated by name:

- `o_assets.projectId`
- `o_assets.name`
- `o_assets.type` (`role`, `scene`, `tool`, `clip`, `audio`)
- `o_assets.describe`
- `o_assets.prompt`

The relationship between scripts and assets is not a JSON field. It is a join
table:

- `o_scriptAssets.scriptId`
- `o_scriptAssets.assetId`

Correct relationship:

```text
Project 1:N Asset
ScriptEpisode N:N Asset
```

Important semantic detail:

- Base assets are project-level canonical objects.
- Their usage is episode-specific through `o_scriptAssets`.
- Asset extraction can process several scripts together, but each returned
  asset includes the script ids in which it appears.

### Derived Assets

Current model:

- `derived_assets.projectId`
- `derived_assets.baseAssetId`
- `derived_assets.kind`
- `derived_assets.name`
- `derived_assets.prompt`
- `derived_assets.referenceImagePath`
- `derived_assets.generatedImagePath`
- `derived_assets.usageScenario`

Current status:

- This is close to the intended relationship.
- It correctly represents `Asset 1:N DerivedAsset`.

Current gaps:

- No explicit relation to script episodes.
- No explicit relation to storyboard rows.
- If derived assets are visible in a storyboard, they need to be referenceable
  through the same ordered storyboard-asset join mechanism as base assets.

### Asset Images

An external reference model stores generated or uploaded asset media in `o_image`:

- `o_image.assetsId`
- `o_image.filePath`
- `o_image.type`
- `o_image.state`
- `o_image.errorReason`

The current selected image for an asset is referenced from:

- `o_assets.imageId`

Correct relationship:

```text
Asset 1:N ImageFile
Asset 1:1 selected ImageFile
```

### Storyboard Rows

An external reference model stores storyboard panel rows in `o_storyboard`:

- `projectId`
- `scriptId`
- `track`
- `trackId`
- `index`
- `duration`
- `prompt`
- `videoDesc`
- `filePath`
- `shouldGenerateImage`
- `state`
- `reason`

Correct relationship:

```text
ScriptEpisode 1:N StoryboardRow
```

Each storyboard row belongs to a script episode. Rows are ordered by `index`.

### Storyboard Asset References

external reference links storyboard rows to visible assets with a join table:

- `o_assets2Storyboard.storyboardId`
- `o_assets2Storyboard.assetId`

Rows are read back in insertion order, so the asset reference order is
meaningful. Storyboard image generation uses the associated asset images as
reference images.

Correct relationship:

```text
StoryboardRow N:N Asset
StoryboardRow N:N DerivedAsset
```

### Storyboard Images

Storyboard image generation updates the storyboard row itself:

- `o_storyboard.filePath`
- `o_storyboard.state`
- `o_storyboard.reason`

Generation uses:

- The storyboard row prompt
- The project image model and quality settings
- The project video aspect ratio
- The ordered asset images linked through `o_assets2Storyboard`

Correct relationship:

```text
StoryboardRow 1:N generated image attempts
StoryboardRow 1:1 current selected storyboard image
```

An external reference model stores the current image directly on the storyboard row, while image
attempt details are represented through generation state and file paths.

### Video Tracks

Current model:

- `video_tracks.projectId`
- `video_tracks.order`
- `video_tracks.storyboardId`
- `video_tracks.prompt`
- `video_tracks.referenceAssetIds` JSON
- `video_tracks.storyboardImagePath`
- `video_tracks.lastFrameImagePath`
- `video_tracks.durationSec`
- `video_tracks.model`
- `video_tracks.selectedCandidateId`
- `video_tracks.audioAssetIds` JSON

Current issue:

- The worker currently requires `videoTracks.storyboardId`, which implies one
  track maps to one storyboard.
- external reference allows one track to aggregate multiple storyboard rows.
- Track references are stored in JSON arrays instead of a normalized reference
  table.
- There is no `scriptEpisodeId` on the track.

Recommended correction:

```text
video_tracks.scriptEpisodeId
video_track_storyboards(videoTrackId, storyboardId, order)
video_track_references(videoTrackId, sourceKind, sourceId, role, order)
```

The video prompt worker should support both:

- Single storyboard track
- Multi-storyboard track

### Video Prompt Generation

external reference builds video prompts from a video track by gathering:

- Storyboard rows belonging to the track
- The rows' `videoDesc`
- The rows' durations
- Linked asset images from `o_assets2Storyboard`
- Optional audio references from role-to-audio bindings
- Project art style and selected video model prompt format

The generated prompt is saved to:

- `o_videoTrack.prompt`

Correct relationship:

```text
VideoTrack 1:1 video prompt text
VideoTrack N:N reference media
```

### 单对象提示词依赖闭包

四类对象的提示词字段仍由原业务行持有：

- `assets.prompt`
- `derived_assets.prompt`
- `storyboards.visual_prompt`
- `video_tracks.prompt`

生成执行不新增第二份 Prompt 业务表。`tasks.type = prompt_generation` 的 payload 保存任务开始时
的提示词指纹、完整依赖闭包指纹和 manifest，用于去重、页面状态恢复和并发写入保护。

关系真相及回退规则：

```text
Asset -> Project.artStyle -> unique enabled style Skill -> object section
DerivedAsset -> Base Asset -> Project.artStyle -> derivative section
Storyboard -> ScriptEpisode
Storyboard -> ordered storyboard_assets -> Asset | DerivedAsset -> Base Asset
Storyboard -> same-scene Storyboards
Storyboard -> optional storyboard_table / shooting_plan workspace
VideoTrack -> ordered video_track_storyboards -> Storyboards
VideoTrack -> ordered video_track_references
```

- `storyboard_assets` 非空时禁止混入 `relatedAssetIds` 或 `videoDesc.assetIds`；仅主关系为空时允许声明的 legacy fallback。
- `video_track_storyboards` 非空时禁止使用 `video_tracks.storyboardId`；仅主关系为空时允许 fallback。
- 所有关联行和对象必须再次校验 `projectId`。
- 衍生资产引用必须继续解析基础资产。
- 每个 resolved node 必须有消费回执；无回执、必需依赖缺失或运行期间指纹变化时不得写回业务字段。

### Video Candidates and Selection

Each video generation creates a row in `o_video`:

- `projectId`
- `scriptId`
- `videoTrackId`
- `filePath`
- `state`
- `errorReason`
- `time`

The selected video is referenced from the track:

- `o_videoTrack.videoId` or equivalent selected video id

Correct relationship:

```text
VideoTrack 1:N VideoCandidate
VideoTrack 1:1 selected VideoCandidate
```

### Audio Assets and Role Binding

external reference models audio assets as an asset tree:

- Parent audio asset: an audio group or voice set
- Child audio assets: concrete audio files
- Child audio files point to `o_image` rows with `type = "audio"`

Role-to-audio matching is stored in:

- `o_assetsRole2Audio.assetsRoleId`
- `o_assetsRole2Audio.assetsAudioId`

When building video references, external reference can resolve bound audio files for
assets visible in a storyboard or video track.

Correct relationship:

```text
Project 1:N AudioAssetGroup
AudioAssetGroup 1:N AudioFileAsset
CharacterAsset N:1 AudioAssetGroup
VideoTrack N:N AudioFileAsset references
```

## Current MarkArtLand State

### Existing Tables and Their Current Shape

MarkArtLand currently has:

- `projects`
- `novels`
- `chapters`
- `chapter_events`
- `script_workspaces`
- `production_workspaces`
- `character_bios`
- `worldbuilding`
- `episode_outlines`
- `assets`
- `derived_assets`
- `image_flows`
- `audio_bindings`
- `storyboards`
- `video_tracks`
- `video_candidates`
- `tasks`

The table names are close to the intended domain, but several relationships
are incomplete.

### Script Workspaces

Current model:

```text
script_workspaces(projectId, kind)
unique(projectId, kind)
kind = skeleton | strategy | script
```

Current issue:

- `skeleton` and `strategy` are correctly project-level 1:1 workspaces.
- `script` is incorrectly modeled as one project-level workspace.
- Multi-episode script output cannot be represented as separate durable rows.

Required correction:

```text
script_workspaces:
  keep only project-level planning documents

script_episodes:
  Project 1:N ScriptEpisode
```

### Production Workspaces

Current model:

```text
production_workspaces(projectId, kind)
unique(projectId, kind)
kind = shooting_plan | asset_list | storyboard_table | storyboard_panel | video_tracks
```

Current issue:

- Production workspaces are project-level singletons.
- External reference production workspaces are episode/script-scoped.
- A project with multiple episodes needs multiple shooting plans, storyboard
  tables, storyboard panels, and video-track workspaces.

Required correction:

```text
episode_production_workspaces(projectId, scriptEpisodeId, kind)
unique(projectId, scriptEpisodeId, kind)
```

### Assets

Current model:

- `assets.projectId`
- `assets.type`
- `assets.name`
- `assets.description`
- `assets.prompt`
- `assets.referenceImagePath`
- `assets.generatedImagePath`
- `assets.relatedScriptIds` JSON
- `assets.relatedStoryboardIds` JSON
- `assets.voiceId`
- `assets.voiceBindState`
- `assets.filePath`

Current issue:

- Base assets are correctly project-scoped.
- Script and storyboard relationships are stored as JSON arrays.
- JSON relationship fields make querying, validation, deletion, ordering, and
  per-episode filtering weaker than join tables.

Recommended correction:

```text
script_episode_assets(scriptEpisodeId, assetId)
storyboard_assets(storyboardId, assetId, order)
```

Keep `assets` as the canonical project-level asset library.

### Derived Assets

Current model:

- `derived_assets.projectId`
- `derived_assets.baseAssetId`
- `derived_assets.kind`
- `derived_assets.name`
- `derived_assets.prompt`
- `derived_assets.referenceImagePath`
- `derived_assets.generatedImagePath`
- `derived_assets.usageScenario`

Current status:

- This is close to the intended relationship.
- It correctly represents `Asset 1:N DerivedAsset`.

Current gaps:

- No explicit relation to script episodes.
- No explicit relation to storyboard rows.
- If derived assets are visible in a storyboard, they need to be referenceable
  through the same ordered storyboard-asset join mechanism as base assets.

### Media / Image Files

Current model:

- Asset images are stored directly on `assets`.
- Derived asset images are stored directly on `derived_assets`.
- Storyboard images are stored directly on `storyboards`.
- Video candidates have their own table.

Current issue:

- Image/audio/video files are not represented by one common media table.
- Candidate or historical image attempts are weakly represented.
- It is harder to inspect generation history or reuse media references across
  production steps.

Recommended correction:

Consider a unified `media_files` table, or separate `asset_images`,
`storyboard_images`, and `audio_files` tables if the product needs distinct
lifecycles.

### Audio Binding

Current model:

- `audio_bindings.characterAssetId`
- `audio_bindings.audioAssetId`
- `audio_bindings.ttsModel`
- `audio_bindings.voiceId`
- `assets.voiceId`
- `assets.voiceBindState`

Current status:

- Good for deterministic TTS voice binding.

Current gap:

- external reference also supports audio assets as concrete reference media.
- MarkArtLand lacks a clear audio asset group/file model.
- Video tracks can store `audioAssetIds` JSON, but the full reference chain is
  not normalized.

Recommended correction:

```text
audio_asset_groups
audio_files
character_audio_bindings
video_track_references
```

Alternatively, keep audio in `assets(type = "audio")`, but add explicit parent
and file/reference relationships rather than relying only on generic fields.

### Storyboards

Current model:

- `storyboards.projectId`
- `storyboards.episode`
- `storyboards.sceneNo`
- `storyboards.order`
- `storyboards.durationSec`
- `storyboards.trackId`
- `storyboards.visualPrompt`
- `storyboards.videoDesc`
- `storyboards.relatedAssetIds` JSON
- `storyboards.imagePath`
- `storyboards.needsImageGeneration`
- `storyboards.generationState`

Current issue:

- Storyboards are grouped by `episode` number, not a durable
  `scriptEpisodeId`.
- Asset references are stored as JSON, not an ordered join table.
- There is no strong link from storyboard rows back to the script episode that
  generated them.

Recommended correction:

```text
storyboards.scriptEpisodeId
storyboard_assets(storyboardId, assetId, order)
```

Keep `episode` as a display/order field, not as the primary relational key.

### Video Tracks

Current model:

- `video_tracks.projectId`
- `video_tracks.order`
- `video_tracks.storyboardId`
- `video_tracks.prompt`
- `video_tracks.referenceAssetIds` JSON
- `video_tracks.storyboardImagePath`
- `video_tracks.lastFrameImagePath`
- `video_tracks.durationSec`
- `video_tracks.model`
- `video_tracks.selectedCandidateId`
- `video_tracks.audioAssetIds` JSON

Current issue:

- The worker currently requires `videoTracks.storyboardId`, which implies one
  track maps to one storyboard.
- external reference allows one track to aggregate multiple storyboard rows.
- Track references are stored in JSON arrays instead of a normalized reference
  table.
- There is no `scriptEpisodeId` on the track.

Recommended correction:

```text
video_tracks.scriptEpisodeId
video_track_storyboards(videoTrackId, storyboardId, order)
video_track_references(videoTrackId, sourceKind, sourceId, role, order)
```

The video prompt worker should support both:

- Single storyboard track
- Multi-storyboard track

### Video Candidates

Current model:

- `video_candidates.trackId`
- `video_candidates.projectId`
- `video_candidates.filePath`
- `video_candidates.remoteJobId`
- `video_candidates.state`
- `video_candidates.errorReason`
- `video_candidates.durationSec`

Current status:

- This matches the intended `VideoTrack 1:N VideoCandidate` model.
- `video_tracks.selectedCandidateId` is also the right direction.

Current gap:

- Candidate rows should inherit or be queryable by `scriptEpisodeId` through the
  parent track.

### Agent State Tools

Current model:

The agent can read many state kinds:

- `script_workspace`
- `production_workspace`
- `chapter_events`
- `chapters`
- `character_bios`
- `worldbuilding`
- `episode_outlines`
- `assets`
- `derived_assets`
- `storyboards`
- `video_tracks`
- others

But the agent can currently write only a much smaller subset:

- `script_workspace`
- `production_workspace`
- `chapter_events`
- `creative_memory`

Current issue:

- Skills instruct the model to produce XML-tagged content like
  `<adaptationStrategy>...</adaptationStrategy>` and
  `<scriptItem name="...">...</scriptItem>`.
- The runtime does not automatically parse those XML outputs into the correct
  durable state.
- There are no dedicated write APIs for script episodes, storyboard rows, video
  tracks, or episode production workspaces.

Recommended correction:

Add explicit structured tools, or extend `write_project_state`, for:

- `script_episode`
- `script_episodes`
- `episode_production_workspace`
- `script_episode_assets`
- `derived_assets`
- `storyboards`
- `storyboard_assets`
- `video_tracks`
- `video_track_storyboards`
- `video_track_references`

Do not rely on the model to output XML and then remember to manually call a
generic workspace writer.

## Relationship Matrix

| Object | Correct Scope | Cardinality | Canonical Shape | Current MarkArtLand Status |
|---|---|---:|---|---|
| Project | User | User 1:N Project | structured row | correct |
| Novel | Project | Project 1:N Novel | structured row | mostly correct |
| Chapter | Novel/Project | Novel 1:N Chapter | Markdown/text + metadata | correct |
| Chapter event | Chapter/Project | Chapter 1:N Event | structured table row | mostly correct |
| Story skeleton | Project | Project 1:1 | Markdown | correct |
| Adaptation strategy | Project | Project 1:1 | Markdown | storage exists, agent write path weak |
| Script episode | Project | Project 1:N | Markdown per episode | missing |
| Episode production workspace | Script episode | ScriptEpisode 1:N workspace kinds | Markdown/JSON by kind | missing; currently project-level |
| Base asset | Project | Project 1:N | structured row | exists |
| Script-asset usage | Script episode | ScriptEpisode N:N Asset | join table | missing; currently JSON-like |
| Derived asset | Base asset | Asset 1:N DerivedAsset | structured row | exists |
| Asset image | Asset | Asset 1:N, selected 1:1 | media/file row | partially direct fields |
| Audio asset group | Project | Project 1:N | structured row | missing or implicit |
| Audio file | Audio group | AudioGroup 1:N | media/file row | missing or implicit |
| Character-audio binding | Character asset | Character N:1 AudioGroup/Voice | structured relation | partially exists |
| Storyboard table | Script episode | ScriptEpisode 1:1 | Markdown table | missing EP scope |
| Storyboard row | Script episode | ScriptEpisode 1:N | structured row | exists but no scriptEpisodeId |
| Storyboard-asset usage | Storyboard row | Storyboard N:N Asset | ordered join table | missing; currently JSON |
| Storyboard image | Storyboard row | Storyboard 1:N attempts, selected 1:1 | media/file row | partially direct fields |
| Video track | Script episode | ScriptEpisode 1:N | structured row | exists but no scriptEpisodeId |
| Track-storyboard membership | Video track | VideoTrack 1:N StoryboardRow | ordered join table | missing; current worker assumes 1:1 |
| Track media references | Video track | VideoTrack N:N Media/Asset/Audio | ordered join table | missing; currently JSON/direct fields |
| Video prompt | Video track | VideoTrack 1:1 | text | exists |
| Video candidate | Video track | VideoTrack 1:N | media/file row | exists |
| Selected video | Video track | VideoTrack 1:1 Candidate | foreign key | exists |

## Recommended Implementation Direction

### 1. Add the Missing Episode Script Entity

Introduce `script_episodes`:

```text
id
projectId
episode
title/name
content
structured
version
createdAt
updatedAt
```

Migrate existing `script_workspaces(kind = "script")` content by parsing
`<scriptItem name="...">...</scriptItem>` blocks into rows. If no XML blocks
exist, preserve the old content as one script episode.

### 2. Restrict `script_workspaces` to Project-Level Planning

Keep:

- `skeleton`
- `strategy`

Deprecate or convert:

- `script`

### 3. Scope Production Workspaces to Script Episodes

Add `episode_production_workspaces`:

```text
id
projectId
scriptEpisodeId
kind
content
structured
version
updatedAt
unique(projectId, scriptEpisodeId, kind)
```

Use it for:

- shooting plan
- asset list notes if needed
- storyboard table
- storyboard panel notes if needed
- video track notes if needed

Do not use this table as the only storage for row-based objects.

### 4. Normalize Production Relationships

Add:

```text
script_episode_assets(scriptEpisodeId, assetId)
storyboard_assets(storyboardId, assetId, order)
video_track_storyboards(videoTrackId, storyboardId, order)
video_track_references(videoTrackId, sourceKind, sourceId, role, order)
```

This makes the production graph queryable and prevents cross-episode leakage.

### 5. Update Agent Write Contracts

Add explicit state-write operations for:

- Writing project-level adaptation strategy
- Upserting one or more script episodes
- Upserting episode production workspaces
- Upserting script episode asset relationships
- Upserting storyboard rows
- Upserting storyboard asset relationships
- Upserting video tracks
- Upserting video track storyboard membership
- Upserting video track references

The agent should be able to save durable state without relying on the final
assistant text.

### 6. Update UI Around Script Episodes

The script page should show:

- Project-level tabs: story skeleton, adaptation strategy
- Script episode list/table
- Script episode editor/viewer

The production page should require a selected script episode before showing:

- Shooting plan
- Assets used by this episode
- Derived assets needed by this episode
- Storyboard table
- Storyboard panel rows
- Video tracks and candidates

### 7. Update Workers

Video prompt generation should support:

- One track linked to one storyboard
- One track linked to multiple storyboards

Image generation should use normalized storyboard asset references in stable
order, not JSON arrays.

Video generation should use normalized video track references, including:

- storyboard image references
- asset image references
- derived asset references
- optional audio references

# Schema 设计备忘录

本文记录当前数据库 schema 与迁移历史，供架构分析、功能开发、重构和数据迁移时参考。

## 使用边界

- 当前事实源是 `packages/db/src/schema.ts`。
- 历史演进事实源是 `packages/db/drizzle/*.sql`。
- 本文是便于阅读的说明，不是新的 schema 定义入口。
- 修改数据表或迁移文件时，必须同步核对并更新本文。
- 本次快照日期：2026-06-22。

当前数据库包含 38 张数据表、13 个迁移文件、0 个数据库视图。

## 数据表

### 用户与项目

| 表名 | 说明 |
|---|---|
| `users` | 用户账号、密码摘要、语言及创建时间。 |
| `projects` | 项目主表，保存项目类型、风格、集数、画面规格及默认模型。 |
| `settings` | 系统级键值配置。 |

### 小说与故事结构

| 表名 | 说明 |
|---|---|
| `novels` | 小说主记录，包含导入或创作模式、创意、风格、初始化设置和状态。 |
| `story_bible` | 小说故事圣经，保存结构化世界观、人物和剧情约束及生成状态。 |
| `novel_memory` | 小说连续创作记忆，包括滚动摘要、关键事实、末尾上下文和处理进度。 |
| `chapters` | 小说章节正文、提纲、摘要、章节顺序及写作和事件提取状态。 |
| `chapter_events` | 章节内事件，保存人物、核心事件、时长、情绪强度和改编价值等分析结果。 |

### 剧本与制作规划

| 表名 | 说明 |
|---|---|
| `script_workspaces` | 项目级剧本工作区，按类型保存文本、结构化结果和版本。 |
| `script_episodes` | 分集剧本正文、结构化内容、集号、版本和提取状态。 |
| `episode_production_workspaces` | 单集制作工作区，保存分镜表、资产表、视频轨道等阶段结果。 |
| `character_bios` | 项目角色小传，包括身份、性格、外貌、人物弧和语言风格。 |
| `worldbuilding` | 世界观条目，按类别保存设定内容。 |
| `episode_outlines` | 分集大纲、钩子、付费点、覆盖事件和目标时长。 |
| `production_workspaces` | 项目级制作工作区，保存不同制作阶段的文本及结构化数据。 |

### 资产与媒体生产

| 表名 | 说明 |
|---|---|
| `assets` | 基础资产，包括角色、场景、道具、视频、音频及其生成状态和文件路径。 |
| `derived_assets` | 从基础资产派生的变体，记录用途、提示词、参考图和生成结果。 |
| `script_episode_assets` | 分集剧本与基础或派生资产的多对多关联。 |
| `image_flows` | 图片生成任务，保存参考图、提示词、模型、尺寸、结果和状态。 |
| `audio_bindings` | 角色与音频、声音、语音模型之间的绑定关系。 |
| `storyboards` | 分镜行，包含镜头顺序、时长、画面提示词、字幕、图片及语音生成状态。 |
| `storyboard_assets` | 分镜与基础或派生资产的有序关联。 |
| `video_tracks` | 视频生成单元，保存所属分集、分镜素材、首尾帧、模型和生成状态。 |
| `video_track_storyboards` | 视频轨道与多个分镜行之间的有序关联。 |
| `video_track_references` | 视频轨道使用的图片、音频等有序媒体引用及其用途。 |
| `video_candidates` | 某个视频轨道的候选视频、远程任务编号和生成状态。 |
| `media_candidates` | 通用图片、音频或视频候选结果，支持选择其中一个作为当前结果。 |

### 任务、模型与系统能力

| 表名 | 说明 |
|---|---|
| `tasks` | 后台任务队列，保存类型、状态、载荷、重试次数、时间及失败原因。 |
| `provider_configs` | 服务提供方配置、启用模型、并发量、限速及连通性测试结果。 |
| `model_bindings` | 项目级或全局的文本、图片、视频、语音模型槽位绑定。 |
| `director_styles` | 导演风格配置，包括画风、镜头、色彩、灯光、节奏和表演规则。 |
| `genre_strategies` | 不同题材的改编策略、叙事节奏、钩子模式和受众说明。 |
| `creative_memory` | 项目创作记忆，按类型保存可长期复用的上下文。 |
| `version_snapshots` | 各类业务对象的历史版本快照及版本说明。 |
| `agent_sessions` | 智能体会话、冻结的系统提示词、消息、结构化转录、压缩分块及会话状态。 |
| `skill_registry` | 技能注册表，保存名称、路径、摘要、版本和启用状态。 |
| `usage_records` | 模型调用用量、缓存命中、成本、完成原因、错误码和执行参数。 |
| `comfy_api_files` | 工作流 API 文件，保存图片或视频工作流 JSON、适配状态、错误信息及能力映射元数据。 |

## 核心数据关系

### 主业务链路

```mermaid
flowchart LR
  User["用户 users"] -->|"1:N"| Project["项目 projects"]

  Project -->|"1:N"| Novel["小说 novels"]
  Project -->|"1:0..1"| Bible["故事圣经 story_bible"]
  Bible -->|"N:1"| Novel
  Novel -->|"1:1 或 1:0"| Memory["小说记忆 novel_memory"]
  Novel -->|"1:N"| Chapter["章节 chapters"]
  Chapter -->|"1:N"| Event["章节事件 chapter_events"]

  Project -->|"1:N"| Episode["分集剧本 script_episodes"]
  Episode -->|"1:N"| EpisodeWorkspace["单集制作工作区 episode_production_workspaces"]
  Episode -->|"1:N"| Storyboard["分镜 storyboards"]
  Episode -->|"1:N"| Track["视频轨道 video_tracks"]

  Project -->|"1:N"| Asset["基础资产 assets"]
  Asset -->|"1:N"| DerivedAsset["派生资产 derived_assets"]
  Episode --> EpisodeAsset["剧本资产关联 script_episode_assets"]
  EpisodeAsset --> Asset
  EpisodeAsset --> DerivedAsset

  Storyboard --> StoryboardAsset["分镜资产关联 storyboard_assets"]
  StoryboardAsset --> Asset
  StoryboardAsset --> DerivedAsset

  Track --> TrackStoryboard["轨道分镜关联 video_track_storyboards"]
  TrackStoryboard --> Storyboard
  Track -->|"1:N"| TrackReference["轨道媒体引用 video_track_references"]
  Track -->|"1:N"| VideoCandidate["视频候选 video_candidates"]
```

图中箭头表达当前业务归属。只有下文标记为“外键”的关系由数据库直接强制，其余关系由写入服务和查询逻辑维护。

### 关系矩阵

| 父对象 | 子对象或关联表 | 基数 | 关联字段 | 完整性方式 | 说明 |
|---|---|---:|---|---|---|
| `users` | `projects` | 1:N | `projects.user_id -> users.id` | 外键 | 一个用户可以拥有多个项目。 |
| `projects` | `novels` | 1:N | `novels.project_id -> projects.id` | 外键 | 小说明确归属于项目。 |
| `projects` | `story_bible` | 1:0..1 | `story_bible.project_id` | 逻辑关联 + 项目唯一约束 | 当前限制为每个项目最多一份故事圣经。 |
| `novels` | `story_bible` | 1:N | `story_bible.novel_id -> novels.id` | 外键 | 每条故事圣经必须指向小说；数据库没有对 `novel_id` 单独设置唯一约束，项目一致性由应用层保证。 |
| `novels` | `novel_memory` | 1:0..1 | `novel_memory.novel_id -> novels.id` | 外键 + 小说唯一约束 | 每部小说最多一份连续创作记忆。 |
| `novels` | `chapters` | 1:N | `chapters.novel_id -> novels.id` | 外键 | `novel_id + idx` 唯一，确保同一小说中章节顺序不重复。 |
| `chapters` | `chapter_events` | 1:N | `chapter_events.chapter_id -> chapters.id` | 外键 | `chapter_id + ord` 唯一，确保同一章节中事件顺序不重复。 |
| `projects` | `script_workspaces` | 1:N | `project_id + kind` | 逻辑关联 + 唯一约束 | 同一项目、同一工作区类型只能有一条记录。 |
| `projects` | `script_episodes` | 1:N | `script_episodes.project_id` | 逻辑关联 | `project_id + episode` 只有普通索引，没有唯一约束。 |
| `script_episodes` | `episode_production_workspaces` | 1:N | `script_episode_id -> script_episodes.id` | 外键 + 复合唯一约束 | 同一项目、分集和工作区类型只能有一条记录。 |
| `projects` | `production_workspaces` | 1:N | `project_id + kind` | 逻辑关联 + 唯一约束 | 项目级制作工作区按类型唯一。 |
| `projects` | `assets` | 1:N | `assets.project_id` | 逻辑关联 | 基础资产以项目为查询和隔离范围。 |
| `assets` | `derived_assets` | 1:N | `derived_assets.base_asset_id -> assets.id` | 外键 | 派生资产必须指向基础资产。 |
| `projects` | `director_styles` | 1:N | `director_styles.project_id` | 可空逻辑关联 | 导演风格可以是项目专属，也可以不绑定项目。 |
| `director_styles` | `projects` | 1:N | `projects.director_style_id` | 可空逻辑关联 | 项目可选择一个导演风格；数据库没有外键。 |
| `script_episodes` | `script_episode_assets` | N:N | `script_episode_id`、`asset_kind + asset_id` | 分集侧外键 + 资产侧多态逻辑关联 | 资产可以来自 `assets` 或 `derived_assets`；三字段组合唯一。 |
| `script_episodes` | `storyboards` | 1:N | `storyboards.script_episode_id` | 可空逻辑关联 | 分镜保存分集归属，但当前没有数据库外键。 |
| `storyboards` | `storyboard_assets` | N:N | `storyboard_id`、`asset_kind + asset_id` | 分镜侧外键 + 资产侧多态逻辑关联 | 关联表通过 `ord` 保存参考资产顺序；资产组合唯一。 |
| `script_episodes` | `video_tracks` | 1:N | `video_tracks.script_episode_id` | 可空逻辑关联 | 视频轨道保存分集归属，但当前没有数据库外键。 |
| `video_tracks` | `video_track_storyboards` | N:N | `video_track_id`、`storyboard_id` | 双外键 + 组合唯一约束 | 一个视频生成单元可以聚合多个分镜，`ord` 保存分镜顺序。 |
| `video_tracks` | `video_track_references` | 1:N | `video_track_id`、`source_kind + source_id` | 轨道侧外键 + 来源侧多态逻辑关联 | 引用图片、音频或分镜图片等媒体，并以 `role` 和 `ord` 表达用途及顺序。 |
| `video_tracks` | `video_candidates` | 1:N | `video_candidates.track_id -> video_tracks.id` | 外键 | 一个轨道可以产生多个候选视频。 |
| `video_candidates` | `video_tracks` | 1:N | `video_tracks.selected_candidate_id` | 可空逻辑关联 | 轨道可指向一个当前选中的候选项，但数据库没有外键。 |
| 角色资产 | `audio_bindings` | 1:N | `character_asset_id`、`audio_asset_id` | 逻辑关联 | 保存角色资产与音频资产、声音和语音模型的匹配结果。 |
| `chapter_events` | `episode_outlines` | N:N | `episode_outlines.covered_event_ids` | JSON 逻辑关联 | 分集大纲记录其覆盖的章节事件集合。 |
| 业务对象 | `media_candidates` | 1:N | `target_kind + target_id + media_kind` | 多态逻辑关联 | 为资产、派生资产、分镜、图片流程等对象保存通用媒体候选。 |
| 业务对象 | `image_flows` | 1:N | `target_kind + target_id` | 可空多态逻辑关联 | 图片生成流程可绑定目标对象，也可作为独立流程存在。 |
| 业务对象 | `version_snapshots` | 1:N | `object_kind + object_id` | 多态逻辑关联 | 为不同类型对象保存历史版本，不设置通用外键。 |
| 业务对象 | `tasks` | 1:N | `related_object.kind + related_object.id` | JSON 逻辑关联 | 后台任务可指向不同业务对象。 |

### 项目作用域关系

多数业务表包含 `project_id`，用于项目隔离、列表查询和批量清理，但并非都声明了指向 `projects.id` 的数据库外键。

明确具有项目外键的是 `novels.project_id`。其余大量项目字段目前属于逻辑归属，例如：

- 小说链路中的 `story_bible`、`novel_memory`、`chapters`、`chapter_events`；
- 剧本与制作链路中的各类工作区、分集剧本、人物小传、世界观和分集大纲；
- 资产、分镜、视频轨道、媒体候选和后台任务；
- 创作记忆、版本快照、智能体会话和用量记录。

因此，写入时需要同时保证直接父对象和 `project_id` 一致；删除项目或父对象时，也不能假设数据库会自动级联清理这些逻辑子项。当前 schema 未声明级联删除策略。

### 多态关系

以下关联使用“类型 + 标识”指向不同表，无法由单一外键表达：

| 位置 | 类型字段 | 标识字段 | 可能目标 |
|---|---|---|---|
| `script_episode_assets` | `asset_kind` | `asset_id` | `assets`、`derived_assets` |
| `storyboard_assets` | `asset_kind` | `asset_id` | `assets`、`derived_assets` |
| `video_track_references` | `source_kind` | `source_id` | 基础资产、派生资产、分镜图片、音频等媒体来源 |
| `media_candidates` | `target_kind` | `target_id` | 资产、派生资产、分镜、图片流程等生成目标 |
| `image_flows` | `target_kind` | `target_id` | 可接收图片生成结果的业务对象 |
| `version_snapshots` | `object_kind` | `object_id` | 任意支持版本快照的业务对象 |

这些关系的目标存在性、项目一致性和删除清理均由应用层负责。

### 规范化关系与兼容字段

当前 schema 中部分关系已经迁移到关联表，但旧 JSON 或单值字段仍保留。新逻辑应以规范化关联表为主，兼容字段不能被误认为新的关系事实源。

| 规范化关系 | 兼容字段 | 当前含义 |
|---|---|---|
| `script_episode_assets` | `assets.related_script_ids` | 分集与资产关系的旧 JSON 表达。 |
| `storyboard_assets` | `assets.related_storyboard_ids`、`storyboards.related_asset_ids` | 分镜与资产关系的旧 JSON 表达。 |
| `video_track_storyboards` | `video_tracks.storyboard_id` | 单轨道单分镜的旧关联方式。 |
| `video_track_references` | `video_tracks.reference_asset_ids`、`video_tracks.audio_asset_ids` | 轨道媒体引用的旧 JSON 表达。 |
| `media_candidates` | 各业务表上的结果路径字段 | 候选表保存完整候选历史，业务表路径字段仍表示当前或兼容结果。 |

涉及这些关系的写入、删除、迁移或回填必须同时检查规范化表和仍在运行路径中使用的兼容字段，不能只更新其中一侧。

### 关键唯一性与顺序约束

| 约束 | 保护的行为 |
|---|---|
| `story_bible.project_id` 唯一 | 每个项目最多一份故事圣经。 |
| `novel_memory.novel_id` 唯一 | 每部小说最多一份连续创作记忆。 |
| `chapters(novel_id, idx)` 唯一 | 小说内章节顺序不重复。 |
| `chapter_events(chapter_id, ord)` 唯一 | 章节内事件顺序不重复。 |
| `script_workspaces(project_id, kind)` 唯一 | 项目级剧本工作区按类型唯一。 |
| `episode_production_workspaces(project_id, script_episode_id, kind)` 唯一 | 单集制作工作区按类型唯一。 |
| `production_workspaces(project_id, kind)` 唯一 | 项目级制作工作区按类型唯一。 |
| `script_episode_assets(script_episode_id, asset_id, asset_kind)` 唯一 | 同一分集不会重复关联同一资产。 |
| `storyboard_assets(storyboard_id, asset_id, asset_kind)` 唯一 | 同一分镜不会重复关联同一资产。 |
| `video_track_storyboards(video_track_id, storyboard_id)` 唯一 | 同一轨道不会重复收录同一分镜。 |
| `video_track_references(video_track_id, source_kind, source_id, role)` 唯一 | 同一轨道、来源和用途的媒体引用不重复。 |
| `model_bindings(project_id, kind, slot)` 唯一 | 同一作用域和模型槽位只有一个绑定。 |

## 迁移文件

迁移按照文件编号顺序执行。文件名是已落库的历史标识，不应重命名。

| 迁移文件 | 说明 |
|---|---|
| `0000_new_nighthawk.sql` | 初始数据库基线：建立用户、项目、小说、章节、剧本、资产、分镜、视频、任务、模型配置、会话等核心表及索引。 |
| `0001_remarkable_junta.sql` | 新增工作流 API 文件表，用于保存图片或视频工作流 JSON。 |
| `0002_right_sabra.sql` | 新增用量记录表，开始记录模型调用量、缓存、非 Token 用量和成本。 |
| `0003_fast_the_fallen.sql` | 引入分集剧本及规范化关联表；建立单集制作工作区、剧本资产、分镜资产、视频轨道分镜和媒体引用关系，并给分镜、视频轨道增加分集归属。 |
| `0004_supreme_demogoblin.sql` | 给工作流 API 文件增加适配生命周期：状态、错误原因和能力映射元数据。 |
| `0005_chilly_shooting_star.sql` | 给服务提供方配置增加并发量和每分钟限速。 |
| `0006_sad_gamma_corps.sql` | 给分镜增加生成语音的文件路径、状态及错误信息。 |
| `0007_secret_butterfly.sql` | 新增通用媒体候选表，并把已有资产图、分镜图、分镜音频和图片流程结果回填为已选候选项。 |
| `0008_jazzy_loa.sql` | 新增故事圣经和小说连续记忆；给章节补充提纲、摘要及写作状态；给小说补充创作模式、创意、风格、初始化设置和状态。 |
| `0009_agent_conversations.sql` | 给智能体会话增加标题、软删除时间和最后消息时间，并回填已有会话时间。 |
| `0010_story_event_ordering.sql` | 规范化章节和章内事件顺序，修正事件冗余的项目和章节标题，并增加顺序唯一约束。 |
| `0011_agent_transcript.sql` | 给智能体会话增加可恢复的结构化对话转录。 |
| `0012_fresh_vanisher.sql` | 扩展用量记录，增加调用目的、输出上限、超时、完成原因和错误码。 |

## 维护规则

1. 新增、删除或重命名表时，同步更新表数量、所属分类和说明。
2. 新增迁移时，按编号追加文件名和迁移目的，不改写既有迁移的历史语义。
3. 表结构发生变化时，以 `schema.ts` 和最新迁移结果为准，不从本文反向生成代码。
4. 迁移包含历史数据回填或约束收紧时，说明旧数据如何规范化以及新增约束保护什么行为。
5. 文档核对至少覆盖：schema 声明表名集合、迁移文件名集合、最新快照表名集合。
