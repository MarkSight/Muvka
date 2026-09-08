---
name: comic-drama-production-policy
description: Comic drama production policy — validates creative plans, derives production requirements, and specifies quality gates for the comic_drama scenario (J-03)
allowed-tools: []
execution: inject
disable-model-invocation: true
---

## Responsibilities

This skill covers six production responsibilities for the comic_drama scenario:

1. **validate** — Validate a creative plan against comic_drama semantics: source novel existence for adaptations, story structure (scenes, lines), dialogue provenance tracking.
2. **requirements** — Derive production requirements: group modes, identity anchor needs, capability notes.
3. **quality** — Quality requirements: identity consistency, verbatim dialogue, speaker alignment, continuity states.
4. **compile** — B-side prompt compilation: the plan slice is compiled through the production prompt compiler for output generation.
5. **material** — F-side material preparation: material manifests are resolved against available asset media.
6. **generation** — E-side generation submission: frozen snapshots are submitted through the wired generation service.

## Rules

- Original ("idea") plans need no novel prerequisite; novel adaptations must cite existing source material.
- Verified facts require a source citation.
- Identity anchors must stay visually consistent across shots.
- Dialogue must match planned lines verbatim.
