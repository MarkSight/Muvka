---
name: ad-series-production-policy
description: Ad series production policy — validates creative plans, derives production requirements, and specifies quality gates for the ad_series scenario (L-03)
allowed-tools: []
execution: inject
disable-model-invocation: true
---

## Responsibilities

This skill covers six production responsibilities for the ad_series scenario:

1. **validate** — Validate a creative plan against ad_series semantics: product claims must be sourced, objective facts require verification, testimonials must be attributed.
2. **requirements** — Derive production requirements: group modes, product reference needs, channel-specific formatting.
3. **quality** — Quality requirements: claim accuracy, product visual consistency, brand guideline compliance.
4. **compile** — B-side prompt compilation: the plan slice is compiled through the production prompt compiler for output generation.
5. **material** — F-side material preparation: material manifests are resolved against available asset media.
6. **generation** — E-side generation submission: frozen snapshots are submitted through the wired generation service.

## Rules

- Objective product claims must be backed by sourced, verified facts.
- Testimonials must be attributed to real speakers.
- Brand visual guidelines must be followed across all shots.
- Product references must use approved media assets.
