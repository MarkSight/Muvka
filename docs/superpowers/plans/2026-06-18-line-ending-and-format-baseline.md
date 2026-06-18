# Line Ending and Format Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish and enforce a cross-platform LF baseline so repository lint does not repeatedly fail because Git and formatter line-ending views differ.

**Architecture:** Keep `.gitattributes` as the canonical checkout policy, verify actual tracked working-tree bytes in the existing repository-policy test, and include lint in the standard validation path. Normalize tracked text mechanically after the failing policy test proves the current regression.

**Tech Stack:** Node.js test runner, Git attributes, EditorConfig, Biome, pnpm, GitHub Actions

---

### Task 1: Add an executable line-ending policy

**Files:**
- Modify: `scripts/repository-policy.test.mjs`

- [ ] **Step 1: Add a failing tracked-file line-ending test**

Add helpers that read `git ls-files -z`, skip absent and binary files, require CRLF for
`.cmd`, `.bat`, and `.ps1`, and require LF without stray carriage returns for other text.
The assertion must list every violating path.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `node --test scripts/repository-policy.test.mjs`

Expected: FAIL listing existing CRLF repository files.

### Task 2: Normalize the tracked baseline

**Files:**
- Modify: tracked repository text files selected by `git ls-files`

- [ ] **Step 1: Normalize actual working-tree bytes**

Use a temporary in-memory Node command to convert tracked non-binary text files to LF,
except `.cmd`, `.bat`, and `.ps1`, which are converted to CRLF. Preserve all other bytes.

- [ ] **Step 2: Run the focused test and verify GREEN**

Run: `node --test scripts/repository-policy.test.mjs`

Expected: PASS for both brand hygiene and line endings.

- [ ] **Step 3: Inspect the normalized baseline**

Run: `git ls-files --eol`

Expected: normal text reports `w/lf`; Windows script exceptions report `w/crlf`; no
tracked text reports `w/mixed`.

### Task 3: Integrate lint into standard validation

**Files:**
- Modify: `package.json`
- Modify: `.github/workflows/release.yml`

- [ ] **Step 1: Make root validation include lint**

Change `validate` to `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

- [ ] **Step 2: Make release validation call the root contract**

Replace separately maintained typecheck, test, and build workflow steps with one
`pnpm validate` step.

### Task 4: Document the durable project rule

**Files:**
- Modify: `docs/DEVELOPMENT.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Document line endings and validation**

State that repository-owned text is LF, Windows scripts are CRLF exceptions,
`.gitattributes` is authoritative, global `core.autocrlf` need not be changed, and
`pnpm validate` is the complete local gate.

- [ ] **Step 2: Record the architecture change**

Add a changelog entry explaining the normalized baseline, executable policy test, and
lint integration.

### Task 5: Verify the complete result

**Files:**
- Verify only

- [ ] **Step 1: Run focused policy tests**

Run: `node --test scripts/repository-policy.test.mjs`

Expected: PASS.

- [ ] **Step 2: Run lint**

Run: `corepack pnpm lint`

Expected: PASS. If non-line-ending diagnostics remain, fix only formatter/linter issues
required by the established Biome configuration.

- [ ] **Step 3: Run complete validation**

Run: `corepack pnpm validate`

Expected: lint, typecheck, tests, and build all PASS.

- [ ] **Step 4: Check repository hygiene**

Run: `git diff --check` and inspect `git status --short`.

Expected: no whitespace errors and no temporary scripts or generated residue.

No commit step is included because this managed workspace exposes `.git` read-only and
already contains unrelated in-progress changes that must remain untouched.
