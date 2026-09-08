# production_v1: keep

---
name: promo-narrative-strategy
description: Create a matrix-driven game-promotion strategy across audience, platform, duration, aspect, narrative style, hook, call to action, and mute readability.
metadata:
  budget: one promotion strategy per invocation
markartland:
  stage: script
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

Use only the canonical runtime calls below.

- `read_project_state({ kind, query? })` reads the project brief, world bible, and current strategy.
- `write_project_state({ kind, action, data })` writes the strategy workspace.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path.

## Execution contract

1. Read the project brief, world bible, and project video settings.
2. Write a strategy matrix that can be consumed by independent clip recipes. Keep delivery dimensions separate from the one-at-a-time experiment axis.
3. Define what remains understandable with audio removed. The default audio plan uses synchronized generated audio and no separate music bed.
4. Write once with `write_project_state({ kind: "script_workspace", action: "upsert", data: { kind: "strategy", content } })`.
5. Stop after a successful write; do not generate prompts or call any platform service.

## Required structured output

Use these fields as the canonical headings or an equivalent JSON block:

- `audience`: the intended player or buyer segment and its visible motivation.
- `platforms[]`: free-text delivery destinations and their attention constraints.
- `durationTiers[]`: configured duration choices; do not hard-code a single tier.
- `aspectSet[]`: configured delivery aspects, defaulting to the project setting when absent and supporting both horizontal and vertical compositions.
- `narrativeStyles[]`: enabled style identifiers, not display-name comparisons.
- `hookTypes[]`: allowed three-second hook forms.
- `ctaRules`: deterministic end-card and overlay rules; readable text belongs to the finishing layer.
- `mutePolicy`: the visual story and overlay requirements for silent playback.

## Self-check

- Aspect and locale are delivery dimensions, never experiment axes.
- Horizontal and vertical notes are independent compositions, not a crop rule.
- Every chosen duration and style can be traced to project configuration or an enabled package.
- Audio guidance contains no unapproved music requirement and does not ask a generation model to render text.
