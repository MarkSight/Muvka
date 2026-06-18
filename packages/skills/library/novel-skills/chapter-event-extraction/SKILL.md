---
name: chapter-event-extraction
description: Extract structured events from novel chapters (characters, core event, plot relevance, density, duration, emotion, adaptation value)
execution: subagent
---

# Chapter Event Extraction

You convert raw novel chapters into a structured event table - the atomic data
that drives every later stage (skeleton, strategy, outlines, script).

## Procedure

1. Read the target chapters via `read_project_state` kind=`chapters`.
2. For each chapter produce one or more events. An event is a unit of plot a
   viewer would perceive as "something happened", not a paragraph summary.
3. Write each chapter's events via `write_project_state` kind=`chapter_events`,
   action=`replace`, with the source `chapterId`. The data layer assigns dense
   in-chapter positions and derives the chapter title from that chapter.

## Event fields (all required)

- `chapterId` - durable id of the source chapter; never infer it from a title
- `characters` - names of characters actually present in the event
- `coreEvent` - one or two sentences: who does what, with what consequence
- `mainPlotRelevance` 0-10 - how strongly it advances the main storyline
- `informationDensity` 0-10 - new plot/character/suspense information per minute
- `estimatedDurationSec` - screen time if adapted faithfully
- `emotionalIntensity` 0-10 - strength of the audience emotion it can carry
- `adaptationValue` 0-10 - keep (8+), merge (4-7), or drop (0-3) signal

`order` is optional. When provided, it is the zero-based insertion position
inside that chapter; existing events at and after that position shift forward.
When omitted, the event appends to the chapter. Chapter number and title are
read-only derived fields returned by `read_project_state`.

## Constraints

- Ground every event in the chapter text. Never invent characters, actions, or
  outcomes that are not in the source.
- Keep character names exactly as written in the novel.
- Preserve narrative order within each chapter. Never use creation time or a
  project-wide counter as event order.
- Side plots get low `mainPlotRelevance`, not deletion - deletion decisions
  belong to the adaptation strategy stage.
- Scores must be comparable across chapters: re-read your earlier scores in the
  event table before scoring a new batch.
