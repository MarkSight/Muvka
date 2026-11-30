# Development Guide

Setup, launcher commands, validation and packaging. For contribution rules see
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Requirements

- Node.js ≥ 22.12 and pnpm 10.34.5 (see `engines` and `packageManager` in the root `package.json`).
- Windows is the primary development platform; macOS is supported through `muvka.command`.
- The desktop window uses a pinned Electron version (44.4.3). It is prepared once by the install step and is
  never upgraded or reinstalled automatically.

## Launcher

macOS:

```bash
./muvka.command
```

Windows:

```powershell
.\muvka.cmd
```

The launcher menu is in Chinese. The terminal equivalents are:

```bash
node scripts/muvka.mjs install         # install from the lockfile, prepare native modules and Electron
node scripts/muvka.mjs start-web       # build if needed and serve http://127.0.0.1:4520
node scripts/muvka.mjs start-desktop   # open the pinned Electron window
pnpm package:portable                  # Windows x64 self-contained folder
```

`submit-merge` and `release <tag>` (menu items 5 and 6) push, open and merge pull requests and push tags, so they are
maintainers only: they refuse to run unless `gh` reports write access on a non-fork origin. Contributors use a fork and a
pull request instead; see `CONTRIBUTING.md`.

## Manual setup

```bash
corepack prepare pnpm@10.34.5 --activate   # explicit one-time package-manager download
node scripts/muvka.mjs install
pnpm --filter @muvka/web dev               # hot reload on http://127.0.0.1:4520
```

`install` prepares a pnpm cache from the lockfile in an isolated directory, then runs a frozen, offline,
lifecycle-script-free install. Network attempts show live progress, each source is limited to 120 seconds, and
Ctrl+C cancels. It never recovers by deleting dependencies or forcing a reinstall. The launcher does not allow
Corepack to download implicitly, so run the `corepack prepare` command above once.

Data lives in `~/.muvka` by default; override it with `MUVKA_DATA_DIR`. See `.env.example` for the other
variables.

## Repository layout

```text
apps/
  web/        Next.js UI, API routes, local runtime host
packages/
  shared      Shared domain schemas and types
  db          Database schema, migrations, per-project isolation
  agent       Agent runtime
  skills      File-based creative skill library
  providers   Provider and model adaptation layer
  tasks       Async task center
scripts/      Launcher, packaging and repository policy tooling
```

More detail: [dev-rules/repo-map.md](dev-rules/repo-map.md).

## Validation

```bash
pnpm lint          # Biome
pnpm typecheck
pnpm test
pnpm build
pnpm validate      # normalize line endings, then lint + typecheck + test + build
```

Run the tests of the package you changed while you iterate (`pnpm --filter @muvka/<package> test`) and the
full `pnpm validate` before you open a pull request. Validate behavior changes with
`TURBO_FORCE=true pnpm validate`, because a warm Turbo cache can report a stale pass.

By default, test temp files go to the system temp directory under `muvka-vitest`. Set `MUVKA_TEST_TEMP_ROOT`
to put them elsewhere (for example on a RAM disk).

## Text files and line endings

Repository text files use LF on every operating system; the only CRLF exceptions are Windows command and
PowerShell scripts (`.cmd`, `.bat`, `.ps1`). `.gitattributes` is the canonical policy, and `.editorconfig` and
`biome.json` follow the same defaults. You do not need to change `core.autocrlf`. If an editor introduces mixed
line endings, run `pnpm normalize-line-endings`.

## Windows portable package

```powershell
pnpm package:portable
```

The output folder `release/Muvka-Windows-x64/` contains its own Node runtime, the compiled Next application, production
dependencies, the SQLite native binary, migrations and the skill library, and excludes source, tests, source
maps and build caches. Keep the folder structure intact and run `Muvka.exe`. The folder can be moved or copied
to another path; the data directory still follows `MUVKA_DATA_DIR` or the default user directory.
