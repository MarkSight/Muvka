# Flatten Reference Skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the `reference-skills` package layer and expose its category packages directly under the built-in skills library without losing indexed skills.

**Architecture:** Keep the generic recursive loader unchanged. Move the four category directories to the library root, remove the obsolete overview skill, and update loader tests to assert the flattened package and relative paths.

**Tech Stack:** TypeScript, Vitest, filesystem-based skill packages.

---

### Task 1: Lock the flattened index behavior

**Files:**
- Modify: `packages/skills/src/__tests__/loader.test.ts`

- [x] Replace expectations for the `reference-skills` overview and nested paths with expectations for root-level category packages.
- [x] Assert `reference-skills` is absent, `story-skeleton` belongs to `execution`, and its path is `execution/story-skeleton`.
- [x] Run `pnpm --filter @markartland/skills test -- loader.test.ts` and confirm the test fails against the old directory structure.

### Task 2: Flatten the skill packages

**Files:**
- Move: `packages/skills/library/reference-skills/art-skills` to `packages/skills/library/art-skills`
- Move: `packages/skills/library/reference-skills/execution` to `packages/skills/library/execution`
- Move: `packages/skills/library/reference-skills/production-skills` to `packages/skills/library/production-skills`
- Move: `packages/skills/library/reference-skills/story-skills` to `packages/skills/library/story-skills`
- Delete: `packages/skills/library/reference-skills/SKILL.md`

- [x] Move each category directory without changing skill contents.
- [x] Remove the empty `reference-skills` directory.
- [x] Run the focused loader test and confirm it passes.

### Task 3: Verify all skills remain discoverable

**Files:**
- Verify: `packages/skills/library/**/SKILL.md`

- [x] Compare skill names before and after migration and confirm no leaf skill is missing or duplicated.
- [x] Run `pnpm --filter @markartland/skills test`.
- [x] Run `pnpm --filter @markartland/skills build`.
- [x] Inspect Git diff and confirm it contains only directory moves, the removed overview, updated tests, and this plan.
