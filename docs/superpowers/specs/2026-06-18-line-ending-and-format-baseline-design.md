# Line Ending and Format Baseline Design

## Problem

The repository declares LF line endings in `.editorconfig`, `.gitattributes`, and
`biome.json`, but the checked-out working tree is not normalized. Git's global
`core.autocrlf=true` setting has produced hundreds of CRLF files even though the
index stores LF. Git therefore reports no content change for many affected files,
while Biome checks the working-tree bytes and reports formatter failures.

The current validation workflow also omits `pnpm lint`, so this mismatch can remain
undetected until a developer runs the full repository lint locally.

## Goals

- Use LF for repository-owned text files on every supported platform.
- Preserve CRLF only for Windows command and PowerShell scripts.
- Normalize the existing tracked-file baseline once without semantic changes.
- Fail automated validation when tracked files violate the line-ending policy.
- Run lint as part of the standard validation and release validation paths.
- Document the policy and its rationale for future contributors and automation.

## Non-goals

- Reformat unrelated source code beyond what the configured formatter requires.
- Change application behavior or current feature work.
- Enforce or modify a developer's global Git configuration.
- Inspect ignored reference repositories, dependencies, build output, or local data.

## Design

### Canonical repository policy

`.gitattributes` remains the source of truth for Git normalization:

- repository-owned text defaults to `text=auto eol=lf`;
- `.cmd`, `.bat`, and `.ps1` use `text eol=crlf`;
- known binary formats remain marked as binary.

`.editorconfig` and Biome remain aligned with this policy. The documentation will
state that repository settings override platform defaults and that developers do
not need to change global Git configuration.

### Executable policy check

The existing repository-policy test will gain a line-ending check over tracked,
present, non-binary files. It will:

1. obtain tracked paths from Git;
2. classify Windows script extensions as CRLF and other text files as LF;
3. skip binary files;
4. report every path containing a forbidden line ending or mixed line endings.

This check validates actual working-tree bytes, matching what Biome sees. It is
independent of Git's index normalization and therefore catches the failure mode
caused by `core.autocrlf=true`.

### Validation integration

The root `validate` command will run lint before type checking, tests, and build.
The release workflow will call the root validation command instead of maintaining
a separate list that can omit checks.

### Baseline normalization

After the policy test is observed failing against the current checkout, tracked
text files will be normalized according to `.gitattributes`:

- LF for normal repository text;
- CRLF for Windows scripts.

Normalization is mechanical. Existing semantic edits are preserved. Ignored files,
binary files, generated output, dependencies, and local configuration are excluded.

## Verification

Verification must demonstrate:

- the policy test fails before normalization for existing CRLF files;
- the policy test passes after normalization;
- `git ls-files --eol` reports LF for normal tracked text and CRLF only for declared
  Windows script exceptions;
- `pnpm lint` passes, or any remaining diagnostics are identified as pre-existing
  non-line-ending issues;
- the complete `pnpm validate` command passes;
- no temporary normalization scripts remain.

## Documentation and changelog

The contributor-facing project documentation will record the canonical line-ending
rules and the standard validation command. The changelog will record why the
baseline was normalized, which validation paths changed, and that the policy is
designed to remain stable across Windows and Unix checkouts.
