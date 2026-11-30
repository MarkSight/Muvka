# Contributing to Muvka

Thanks for your interest in Muvka! Bug reports, translations, documentation, skills and code are all
welcome. This page is the shortest path from "I want to help" to a merged pull request.

By contributing you agree to the [Contributor License Agreement](CLA.md) and that your contribution is
licensed under the repository [LICENSE](LICENSE). You keep the copyright in what you write. Please also
read the [Code of Conduct](CODE_OF_CONDUCT.md) and [GOVERNANCE.md](GOVERNANCE.md).

## Ways to help

- **Report a bug** with the bug-report template. Include the version, how you run Muvka, and steps to
  reproduce. Never paste API keys or private project content.
- **Report a security issue** privately; see [SECURITY.md](SECURITY.md).
- **Improve translations.** The UI ships in English, 简体中文 and 日本語. Strings live in
  `apps/web/src/lib/i18n/dictionaries.ts`; product terms are governed by
  `apps/web/src/lib/i18n/glossary.json`. Use an existing glossary term when one exists.
- **Write or refine skills.** Creative skills are plain `SKILL.md` files under `packages/skills/library`.
  Each declares its tools and completion contract; read an existing skill and the
  [architecture notes](docs/ARCHITECTURE.md#skill-和工具契约) first. Original, clearly written skills are
  preferred over long copied text.
- **Fix bugs and add features.** For anything larger than a small fix, open an issue first so we can agree
  on the approach before you invest time.

## Development setup

Requirements: Node.js ≥ 22.12 and pnpm 10.34.5 (see `engines` and `packageManager` in
[`package.json`](package.json)).

```bash
git clone https://github.com/MarkSight/Muvka.git
cd Muvka
corepack prepare pnpm@10.34.5 --activate   # explicit, one-time package-manager download
node scripts/muvka.mjs install             # installs from the lockfile and prepares native modules
pnpm --filter @muvka/web dev               # http://127.0.0.1:4520
```

More detail (offline installs, the pinned Electron desktop shell, the Windows portable package) is in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/dev-rules/environment-setup.md](docs/dev-rules/environment-setup.md).
A map of the code is in [docs/dev-rules/repo-map.md](docs/dev-rules/repo-map.md).

The launcher's `submit-merge` and `release` commands are for maintainers only; as a contributor, push a branch to your fork and open a pull request.

## Your first pull request (fork workflow)

External contributors do not push to this repository; you work in your own fork.

```bash
# 1. Fork on GitHub, then clone your fork
git clone https://github.com/<you>/Muvka.git
cd Muvka
git remote add upstream https://github.com/MarkSight/Muvka.git

# 2. Branch from the latest upstream main
git fetch upstream
git switch -c fix/short-description upstream/main

# 3. Work, test, commit (see below), then push to your fork
git push -u origin fix/short-description

# 4. Open a pull request from your fork's branch to MarkSight/Muvka:main
```

Keep your branch current with `git fetch upstream && git rebase upstream/main` and push with
`git push --force-with-lease` (only to your own branch). Maintainers can push fixes to your branch if you leave
"Allow edits from maintainers" ticked.

**The launcher's "submit" and "release" commands are for maintainers.** `node scripts/muvka.mjs submit-merge`
and `release` push, open and merge pull requests and push tags in the repository you are logged in to; they
refuse to run for forks and for accounts without write access. Use plain `git` and the GitHub web UI.

### Issues, labels and getting assigned

- Search existing issues first. Use the bug-report and feature-request templates.
- Issues labelled **`good first issue`** are small and well scoped; **`help wanted`** means we would welcome a
  pull request; **`accepted`** means a maintainer agreed with the approach. Comment on the issue before you
  start so two people do not do the same work. There is no assignment bureaucracy: the first clear plan wins,
  and an issue with no activity for 14 days is open again.
- Questions that are not bugs belong in [SUPPORT.md](SUPPORT.md)'s channels, not in the issue tracker.

### Versions and the changelog

- **Do not change version numbers** (`package.json` versions are bumped by maintainers when merging or
  releasing).
- For a user-visible change, add one short line under today's date in [CHANGELOG.md](CHANGELOG.md), in the
  `New`, `Improved` or `Fixed` group; write it for users, not for developers (no file paths or task codes).
  Maintainers will tidy the wording while merging. Pure refactors, tests and docs do not need an entry.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Keep the change focused. Unrelated cleanups belong in their own pull request.
3. Add or update tests that fail without your change. Prefer testing real behavior over source-text checks.
4. Run the tests for the package you touched and the linter:

   ```bash
   pnpm --filter @muvka/<package> test
   pnpm lint            # Biome; `pnpm lint:fix` applies formatting fixes
   pnpm typecheck
   ```

5. For UI changes, check **both** the dark and light themes and include screenshots in the pull request.
   Use semantic design tokens, not raw colors; see [docs/design-rules/DESIGN.md](docs/design-rules/DESIGN.md).
6. If you add or change user-visible text, add it for all three languages.
7. Open a pull request against `main` and fill in the template.

## Pull request rules

The full rules, including who approves what, are in [GOVERNANCE.md](GOVERNANCE.md). In short:

- **Open an issue first** for features, behavior changes, new dependencies, schema or provider changes. Typos,
  translation fixes and small bug fixes can go straight to a pull request.
- **One logical change per pull request**, with a title of the form `type: summary` (`feat`, `fix`, `docs`,
  `i18n`, `refactor`, `test`, `perf`, `build`, `chore`). Use a branch name such as `fix/short-description`.
  Open a draft pull request if it is not ready for review.
- **This project does not use CI** (by policy). Run the checks above locally and paste the results in the pull request;
  maintainers re-run them before merging.
- **Disclose AI assistance** and state the source and license of anything you did not write yourself.
  Prompts and skill files must be written for Muvka, not copied from other projects.
- **Keep your branch rebased on `main`** without merge commits, and answer every blocking review comment.
- Commit messages are short and imperative; the pull request title becomes the squash-merge commit message.

## Review and approval

- **Pull requests from forks are reviewed by Asher** (@xieyikui699-ai), usually within 7 days, and are merged
  **only after he has reviewed and approved them**. Other maintainers may comment, but nobody merges your pull
  request without his approval.
- Pull requests from collaborators with write access need **one maintainer approval**. Changes to protected areas (license and legal files, security-sensitive code, database schema,
  the credit ledger, provider capability claims, governance files) need the lead maintainer's approval.
- Nobody approves their own pull request. Maintainers merge with **squash merge**; nobody pushes to `main`.
- A pull request with no activity from the author for 30 days after review comments is closed and can be
  reopened.

## Commit identity

Commits carry the author name and email you configure, and they are public. **The choice is yours**: use your
GitHub noreply address (`git config user.email "<id>+<login>@users.noreply.github.com"`, found under GitHub →
Settings → Emails, plus **Block command line pushes that expose my email**) if you prefer privacy, or your own
address if you want it credited to you. Maintainers never rewrite anyone's author or committer records; see
[GOVERNANCE.md](GOVERNANCE.md#8-authorship-and-history).

## Ground rules

- **Do not commit secrets or personal data.** Provider keys belong in the data directory's secrets file,
  never in the repository, logs or tests.
- **Respect package boundaries.** Packages must not import from `apps/web`; database writes go through
  their owning modules. See the architecture notes in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Provider capabilities need evidence.** Mark a model capability as supported only with a contract test
  or a verified deployment; otherwise leave it unverified.
- **No third-party code or text without a compatible license.** If you bring in outside material, say where
  it comes from and under which license in the pull request.
- **Comments explain why,** not what. Source comments in this repository are written in Chinese; English
  comments in new code are accepted too.
- Tests must not call paid services; use mock endpoints and a temporary data directory.

## Reviewing is a conversation

Expect questions rather than commands; we would rather discuss a design than reject it silently.
