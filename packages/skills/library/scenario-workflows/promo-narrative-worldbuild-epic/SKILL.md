# production_v1: keep

---
name: promo-narrative-worldbuild-epic
description: Shape a game promotion clip as a worldbuilding epic with a reveal-first hook and a readable scale curve.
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

- Suitable durations: 30–60 seconds, with a 3-second scale-breaking hook.
- Hook: begin with a moving subject against a large visible landmark or rule change.
- Rhythm: small human scale → environmental reveal → system consequence → wide payoff.
- Camera language: slow push, crane reveal, orbit, and one grounded reaction frame.
- Music direction: none; use synchronized ambience, impact, and dialogue cues.
- Forbidden: lore paragraphs without a visible action, unearned world scale, unreadable text, and a generic logo opening.

Read the world bible, keep its names stable, and write a self-contained clip plan with the world reveal as the causal payoff.
