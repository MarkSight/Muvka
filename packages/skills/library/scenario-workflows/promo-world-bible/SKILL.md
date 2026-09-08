# production_v1: keep

---
name: promo-world-bible
description: Build a reusable game-promotion world bible with a complete world premise, factions, visual anchors, forbidden elements, and signature moments.
metadata:
  budget: one world bible per invocation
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

- `read_project_state({ kind, query? })` reads the project brief and existing script workspaces.
- `write_project_state({ kind, action, data })` writes the world bible workspace.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path.

## Execution contract

1. Read the project brief and current world bible.
2. Write one self-contained world premise that can support independent promotion clips, not a chapter-by-chapter plot.
3. Keep every faction, anchor, and moment shootable: name the visible place, subject, action, and consequence.
4. Write once with `write_project_state({ kind: "script_workspace", action: "upsert", data: { kind: "skeleton", content } })`.
5. Stop after a successful write; do not generate prompts or scripts for individual clips.

## Required structured output

Use these fields as the canonical headings or an equivalent JSON block:

- `worldPremise`: one complete, independent narrative describing the world, player role, central tension, and visible stakes.
- `factions[]`: visually distinct factions with shape, palette, goal, and conflict.
- `toneKeywords[]`: concise, usable tone descriptors.
- `visualAnchors[]`: reusable locations, props, lighting, weather, and motion motifs.
- `forbidden[]`: continuity, safety, and visual contradictions to reject.
- `signatureMoments[]`: independent, shootable moments with a subject, action, and visible payoff.

## Self-check

- The premise is complete without relying on another clip.
- Every moment can be staged or imported from approved gameplay evidence.
- Names and visual anchors remain stable across later scripts and feature cards.
- No invented real-world title, publisher, release claim, or partnership is introduced.
