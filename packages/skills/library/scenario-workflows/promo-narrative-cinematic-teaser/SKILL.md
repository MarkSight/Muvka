# production_v1: keep

---
name: promo-narrative-cinematic-teaser
description: Shape a game promotion clip as a cinematic teaser with controlled mystery, one visible question, and a restrained reveal.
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

- Suitable durations: 15–30 seconds, with a visual anomaly or interrupted action before 3 seconds.
- Hook: reveal a question through motion, a partial view, or a sudden environmental change.
- Rhythm: clue → escalation → withheld answer → one concrete promise at the payoff.
- Camera language: measured dolly, occluded reveal, silhouette, focus change, and one clean final hold.
- Music direction: none; use synchronized atmosphere, silence breaks, and a precise effect cue.
- Forbidden: confusing the viewer without a visible anchor, abstract mystery copy, false gameplay claims, and text rendered inside the frame.

Keep the teaser self-contained: the unanswered question may remain, but the promised experience must be visible.
