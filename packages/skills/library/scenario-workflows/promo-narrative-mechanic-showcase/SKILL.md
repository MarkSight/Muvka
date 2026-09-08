# production_v1: keep

---
name: promo-narrative-mechanic-showcase
description: Shape a game promotion clip as a mechanic showcase with a clear player action, system response, and visible result.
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

- Suitable durations: 15–45 seconds, with the mechanic visible inside the first 3 seconds.
- Hook: movement begins with the mechanic already in motion or on the edge of failure.
- Rhythm: input → rule activation → readable feedback → strategic payoff.
- Camera language: gameplay capture, UI detail, follow camera, and a short result hold.
- Music direction: none; use synchronized input, impact, environment, and result sounds.
- Forbidden: naming a mechanic without demonstrating it, hidden UI state, stacked mechanics, and fake interface footage.

Use imported gameplay evidence where available and distinguish it from any synthesized illustrative beat in the clip plan.
