<!-- Title format: `type: summary` (feat, fix, docs, i18n, refactor, test, perf, build, chore). See GOVERNANCE.md. -->

## What and why

<!-- What does this change, and why? Link the accepted issue: "Closes #123". Typos, translation fixes and
     small bug fixes do not need an issue. -->

## How I tested it

<!-- Paste the commands you ran and their result. There is no hosted CI, so this is what reviewers rely on.
     Behavior changes: include the output of `TURBO_FORCE=true pnpm validate`.
     UI changes: attach Dark and Light screenshots. -->

## Provenance and AI assistance

- [ ] All code, prompts and text here are my own work, or I list below where they come from and under which license
- [ ] I used AI assistance: yes / no (if yes, I have read and understood every line)

<!-- Sources / licenses of anything not written by you: -->

## Checklist

<!-- Pull requests from forks are reviewed by Asher (@xieyikui699-ai) and merged only after his approval. -->

- [ ] One logical change; the title follows `type: summary`
- [ ] Tests added or updated (a bug fix has a test that fails without the fix); no existing test was weakened
- [ ] `pnpm --filter <package> test`, `pnpm lint` and `pnpm typecheck` pass locally
- [ ] User-facing text exists in English, 简体中文 and 日本語 (if the UI is touched)
- [ ] No secrets, personal data or machine-specific paths
- [ ] Branch is rebased on `main` with no merge commits
- [ ] This touches a protected area (license/legal files, security-sensitive code, database schema, credit ledger,
      provider capability claims, governance files) and needs extra approval — see GOVERNANCE.md
- [ ] I agree to the [Muvka CLA](../CLA.md) and the contribution is licensed under the repository [LICENSE](../LICENSE)
