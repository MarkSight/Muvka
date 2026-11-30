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
- **There is no hosted CI.** Run the checks above locally and paste the results in the pull request;
  maintainers re-run them before merging.
- **Disclose AI assistance** and state the source and license of anything you did not write yourself.
  Prompts and skill files must be written for Muvka, not copied from other projects.
- **Keep your branch rebased on `main`** without merge commits, and answer every blocking review comment.
- Commit messages are short and imperative; the pull request title becomes the squash-merge commit message.

## Review and approval

- A maintainer reviews your pull request, usually within 7 days. Ordinary changes need **one maintainer
  approval**. Changes to protected areas (license and legal files, security-sensitive code, database schema,
  the credit ledger, provider capability claims, governance files) need the lead maintainer's approval.
- Nobody approves their own pull request. Maintainers merge with **squash merge**; nobody pushes to `main`.
- A pull request with no activity from the author for 30 days after review comments is closed and can be
  reopened.

## Commit identity

Commits are public and permanent. Use your GitHub **noreply** address as the commit email, not a personal
one: `git config user.email "<id>+<login>@users.noreply.github.com"` (find it under GitHub → Settings →
Emails), and turn on **Block command line pushes that expose my email** in the same settings page.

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
