# production_v1: keep

---
name: promo-narrative-card-reveal
description: Shape a game promotion clip as a card reveal with a legible reveal sequence, an immediate use case, and a visible payoff.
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

- Suitable durations: 15–30 seconds, with the reveal motion or reaction beginning inside 3 seconds.
- Hook: show the draw, flip, burst, or handoff in motion; never open on a static title card.
- Rhythm: anticipation → reveal → ability or lineup proof → immediate use or choice.
- Camera language: macro detail, handoff, snap turn, clean card-to-gameplay transition, and a result hold.
- Music direction: none; use synchronized reveal, interface-adjacent effects, ambience, and dialogue cues.
- Forbidden: asking the image model to render card text, relying on rarity claims without a visible rule, cluttered lineups, and fake interface states.

Keep card naming and overlay copy as deterministic finishing-layer data; the generated frame must remain free of readable text.
