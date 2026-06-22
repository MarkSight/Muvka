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

An external reference model stores derived assets in the same `o_assets` table by linking child
assets to a parent asset:

- `o_assets.assetsId = parentAssetId`

A derived asset may represent an outfit, injury state, time-of-day variant,
damaged prop, pose, expression, or other production variation.

Correct relationship:

```text
Asset 1:N DerivedAsset
ScriptEpisode N:N DerivedAsset
```

The derived asset is also linked to the current script through
`o_scriptAssets`.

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

external reference creates video tracks in `o_videoTrack`:

- `id`
- `projectId`
- `scriptId`
- `duration`
- `prompt`
- `state`
- `reason`
- `videoId` / selected video reference

Storyboard rows are grouped into tracks by a textual `track` group. Rows with
the same track name share a `trackId`. A video track can therefore represent a
group of several storyboard rows.

Correct relationship:

```text
ScriptEpisode 1:N VideoTrack
VideoTrack 1:N StoryboardRow
```

This is a key point: a single video generation unit may be built from multiple
storyboard rows.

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
