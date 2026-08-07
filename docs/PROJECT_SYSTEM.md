# Project System Definition

This document is the permanent reference for MarkArtLand's project model. It
records the corrected relationship between project, novel, script, episodes,
and assets, using an external reference model as the baseline.

## Definition

A project is one complete comic-drama package. It is not a loose workspace
container and it is not a reusable folder for multiple novels.

Canonical relationship:

```text
Project 1:1 SourceNovel
Project 1:1 SeriesScript
Project 1:N ScriptEpisode
```

Project-level settings, such as style, genre, ratio, quality, and default
models, belong to the project because they define the complete work package.
They should be chosen at project creation and remain editable from settings.

## External Reference Baseline

An external reference model asks for project settings before downstream creative work begins. Its
project creation flow includes the work's name, intro, type, art style,
director manual, video ratio, image model, video model, image quality, and
generation mode.

That reference model then injects project information into the script and production
agents. The script agent sees the project name, type, intro, art style, video
ratio, and chapter count. The production agent sees project style plus model
and mode settings for image and video generation.

This means project settings are not incidental UI preferences. They are global
creative and production constraints for the whole comic drama.

## MarkArtLand Target Model

The corrected model is:

- Project: one complete comic-drama work package.
- SourceNovel: the project's single source novel. Novel chapters are slices of
  that one source, not separate novels.
- SeriesScript: the project's whole-series planning layer, including story
  skeleton and adaptation strategy.
- ScriptEpisode: one generated episode script. A project may contain many.
- Episode production workspace: shooting plan, asset list, storyboard, and
  video tracks for one script episode.
- 宣发视频关系：一个宣发片段 = 一个 `script_episode`；一个片段 × 画幅 = 一组
  `video_tracks`。横屏与竖屏是同权交付维度，语言变体在合成层复用同一组视频轨道。
- Asset library: reusable creative assets may cross projects/novels, but asset
  usage must be attached to the project or episode that uses the asset.

The immediate project-level fields are:

- `projectType`
- `name`
- `intro`
- `genre`
- `artStyle`
- `directorStyleId`
- `episodeCount`
- `episodeDurationSec`
- `videoRatio`
- `imageQuality`

## Correction Principles

1. Create a complete project package up front.
2. Treat all novel content in a project as one source novel.
3. Keep series-level planning as one project-level script layer.
4. Store generated scripts as many episode rows, not one project workspace.
5. Scope production work to script episodes.
6. Reuse assets through explicit usage relationships, not by auto-selecting a
   project inside the asset itself.
7. Inject current project settings into agents dynamically each turn, without
   baking mutable settings into the frozen system prompt.

## Implementation Phases

Phase 1: make project creation and agent context project-aware.

- Accept project-level style, ratio, quality, duration, and default model fields
  at creation time.
- Persist those fields directly on `projects`.
- Provide dynamic project context to the agent on every turn while keeping chat
  history clean.

Phase 2: make generation defaults project-aware.

- Resolve image, video, text, and TTS models from project defaults before global
  defaults.
- Keep global model bindings as fallbacks.

Phase 3: fix asset reuse semantics.

- Split reusable asset identity from project or episode usage.
- Keep project and episode usage joins explicit.
- Remove automatic project selection from reusable asset workflows.

Phase 4: tighten novel and script cardinality.

- Enforce one source novel per project at the UI and API level.
- Keep the whole-series script layer as one project-level planning layer.
- Keep episode scripts as `Project 1:N ScriptEpisode`.
