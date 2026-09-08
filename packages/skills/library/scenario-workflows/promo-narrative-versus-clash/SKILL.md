# production_v1: keep

---
name: promo-narrative-versus-clash
description: Shape a game promotion clip as a versus clash with an immediate contrast, legible opposing actions, and a decisive result.
metadata:
  slot: genre_pack
  budget: one style-guided clip plan per invocation
markartland:
  stage: script
  stages: [script]
  roles: [executor]
  skillKind: executor
  completion: state_write
allowed-tools: [read_project_state, write_project_state, read_skill_resource]
required-tools: [write_project_state]
execution: subagent
completion: tool_commit
disable-model-invocation: true
---

## Runtime Tool Use

Use the canonical project-state reads and one structured write. Do not generate prompts.

## Style pack: genre_pack

- Suitable durations: 15–30 seconds, with the opposing forces visible by 3 seconds.
- Hook: start on the collision, reversal, or choice that makes the two sides different.
- Rhythm: establish opposition → exchange action → counter → decisive advantage or open challenge.
- Camera language: matched close-ups, opposing screen directions, lateral tracking, and a centered result frame.
- Music direction: none; use synchronized impact, movement, voice, and environment effects.
- Forbidden: more than two primary opposing forces, unclear screen direction, violence without readable cause, and logo-only conclusions.

Use only approved characters, environments, and gameplay proof; keep the contrast attributable to the selected experiment axis.
