---
name: game-promo-production-policy
description: Game promo production policy — validates creative plans, derives production requirements, and specifies quality gates for the game_promo scenario (K-03)
allowed-tools: []
execution: inject
disable-model-invocation: true
---

## Responsibilities

This skill covers six production responsibilities for the game_promo scenario:

1. **validate** — Validate a creative plan against game_promo semantics: real gameplay proof requires trusted captures, concept scenes must not masquerade as gameplay, unknown dates/links stay unknown.
2. **requirements** — Derive production requirements: group modes, aspect ratio variants, trusted media prerequisites.
3. **quality** — Quality requirements: gameplay proof authenticity, narrative consistency, aspect-ratio-compliant reframing.
4. **compile** — B-side prompt compilation: the plan slice is compiled through the production prompt compiler for output generation.
5. **material** — F-side material preparation: material manifests are resolved against available asset media.
6. **generation** — E-side generation submission: frozen snapshots are submitted through the wired generation service.

## Rules

- Real gameplay proof scenes must be backed by trusted capture media.
- Concept scenes may be AI-generated but must never claim to be real gameplay.
- Dual-aspect reframing (16:9 / 9:16) must use structured aspectNotes.
- World bible is optional context, never a hard prerequisite.
