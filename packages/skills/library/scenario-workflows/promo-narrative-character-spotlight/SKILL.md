# production_v1: keep

---
name: promo-narrative-character-spotlight
description: Shape a game promotion clip as a character spotlight with a tight identity hook and an action-led payoff.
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

- Suitable durations: 15–30 seconds, with a 0–3 second close or decisive movement.
- Hook: show a distinctive silhouette, tool, stance, or first action before explanation.
- Rhythm: identity cue → choice under pressure → ability or gameplay proof → consequence.
- Camera language: close-up, tracked profile, over-shoulder, and one clear reaction or result frame.
- Music direction: none; use synchronized voice, ambience, and ability effects.
- Forbidden: abstract personality labels without physical evidence, cast pileups, glamour-only posing, and in-frame text requests.

Read the approved cast and gameplay proof, then write one independent character-led clip plan with the action proving the identity.
