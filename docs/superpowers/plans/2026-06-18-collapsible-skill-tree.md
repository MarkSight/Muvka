# Collapsible Skill Tree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the skill tree collapsible by default and move executable-skill enablement into compact row checkboxes.

**Architecture:** Keep server tree data unchanged. Add pure client helpers for expansion visibility and checkbox eligibility, then render recursive rows from local expansion state while search temporarily reveals matching paths.

**Tech Stack:** React, TypeScript, TanStack Query, Vitest, Tailwind CSS.

---

### Task 1: Specify tree interaction behavior

**Files:**
- Create: `apps/web/src/app/p/[projectId]/skills/skillTree.test.ts`
- Create: `apps/web/src/app/p/[projectId]/skills/skillTree.ts`

- [x] Write failing tests for default collapse, explicit expansion, search expansion, and executable-skill checkbox eligibility.
- [x] Run the focused test and confirm failure.
- [x] Implement the minimal pure helpers.
- [x] Run the focused test and confirm success.

### Task 2: Implement compact tree controls

**Files:**
- Modify: `apps/web/src/app/p/[projectId]/skills/page.tsx`

- [x] Add local expanded-node state.
- [x] Replace symbols with fixed-width arrows and empty leaf placeholders.
- [x] Render unlabeled right-aligned checkboxes only for executable skills.
- [x] Stop checkbox events from selecting or expanding rows.
- [x] Remove the detail-panel enable control.
- [x] Preserve existing row padding, height, indentation, and tree spacing.

### Task 3: Verify behavior and layout

**Files:**
- Test: `apps/web/src/app/p/[projectId]/skills/skillTree.test.ts`
- Test: `apps/web/src/app/p/[projectId]/skills/skillDisplay.test.ts`

- [x] Run focused tests.
- [x] Run web typecheck.
- [x] Build the web app.
- [x] Inspect the rendered skill page and verify collapsed defaults, expansion, checkbox behavior, and unchanged row density.
