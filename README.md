<div align="center">

# Muvka

**A local-first AI workbench for turning long-form stories into short dramas and comic videos.**

Import a novel → extract events → plan the series → write episode scripts → direct, cast assets and
storyboard → generate video tracks → deliver.

[![License: source-available](https://img.shields.io/badge/license-source--available-blue)](LICENSING.md)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022.12-339933)](package.json)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)](#quick-start)
[![Languages](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87%20%7C%20%E6%97%A5%E6%9C%AC%E8%AA%9E-orange)](#internationalization)

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

</div>

---

## Why Muvka

Producing a serialized short drama with generative AI usually means juggling chat windows, prompt
documents, spreadsheets and folders full of renders. Decisions made in episode 3 are forgotten by
episode 30; a character's face drifts between shots; nobody remembers which candidate was approved.

Muvka treats a project as a **living production package** instead of a pile of prompts. Every stage
leaves durable, structured state behind — what happened in the story, who appears where, which
assets are canonical, which variations are approved, which video tracks are ready — and an agent
can read that state back whenever it needs it.

## Highlights

- **Story → series pipeline.** Import source text, extract chapter events, shape the story skeleton and
  adaptation strategy, then break it into episodes with scripts that stay linked to the original narrative.
- **Production planning in one place.** Director plans, shooting plans, storyboard tables, asset
  lists and video tracks live in a single project instead of scattered tools.
- **Continuity first.** Characters, locations, props, costumes, expressions, injuries, day/night
  states and style rules are tracked as assets and variations, and are carried into every later prompt.
- **A main agent with file-based skills.** One long-lived agent session routes work to creative skills
  (scriptwriting, adaptation, directing, storyboarding, consistency, video prompting, voice binding,
  style control). Skills are plain `SKILL.md` files with explicit tool permissions and completion
  contracts — easy to read, fork and extend.
- **Cache-first, state-outside-the-chat.** The system prompt is frozen at session creation; project
  state lives in SQLite and is read on demand through tools, which keeps long sessions cheap and
  predictable.
- **Autopilot by default.** Generation results are adopted, keyframes approved, continuity warnings
  accepted and delivery reviews passed by a deterministic automation policy — no click-through after
  an image or video finishes. Switch to review mode (globally or per gate) when you want to approve
  every result yourself. Destructive or bulk-cost actions still ask first.
- **A real task center.** Long-running generation jobs are queued, deduplicated, serialized where
  needed, retried, cancelled and recovered after restarts, and linked back to the object they belong to.
- **Bring your own models.** Declarative provider definitions for OpenAI-compatible endpoints,
  Anthropic Claude, DeepSeek, Kimi, MiniMax, OpenRouter, LM Studio, ComfyUI workflows and generic
  image / video / speech APIs. Capabilities are negotiated per model and never claimed without evidence.
- **Local by default.** Projects, media and agent memory live under `~/.muvka` on your machine.
  Outbound network access is fail-closed, and provider keys are never written to the repository,
  logs or client responses.
- **Three UI languages.** English, 简体中文 and 日本語, with a shared terminology glossary.
- **Dark and light themes** built on one design-token system.

## The Pipeline

```text
 Novel / source text
        │
        ▼
 Chapters ──► Events ──► Story skeleton ──► Adaptation strategy
                                                   │
                                                   ▼
                       Episode scripts ◄── Series plan
                              │
                              ▼
        Director plan ──► Assets (characters, scenes, props, variations)
                              │
                              ▼
                  Storyboard ──► Video tracks ──► Audio ──► Delivery / export
```

Every box is structured project state, not chat history.

## Quick Start

**Requirements:** Node.js ≥ 22.12 and pnpm 10.34.5 (see `engines` / `packageManager` in
[`package.json`](package.json)). Windows is the primary development platform; macOS is supported through the launcher (`muvka.command`); other
platforms are untested.

```bash
git clone https://github.com/MarkSight/Muvka.git
cd Muvka
corepack prepare pnpm@10.34.5 --activate   # explicit, one-time package-manager download
node scripts/muvka.mjs install             # installs from the lockfile and prepares native modules
node scripts/muvka.mjs start-web           # serves http://127.0.0.1:4520
```

For development with hot reload:

```bash
pnpm --filter @muvka/web dev
```

A desktop window (pinned Electron) is available with `node scripts/muvka.mjs start-desktop`, and a
self-contained Windows folder can be built with `pnpm package:portable`.
See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for every launcher command.

### Connect your models

Open **Settings → Model Connections** inside the app, add a connection (for example an OpenAI-compatible
base URL and API key, or the address of a ComfyUI server), run the connection test, then pick the
models you want per task: text, image, video and speech. Keys are stored in a secrets file under
the data directory.

### Configuration

Copy [`.env.example`](.env.example) if you need to change defaults. The most common variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUVKA_DATA_DIR` | `~/.muvka` | Where projects, media and the SQLite database live |
| `MUVKA_HOST` | `127.0.0.1` | Bind address; keep it on loopback unless you add your own access control |
| `MUVKA_PORT` | `4520` | HTTP port of the Web application |
| `MUVKA_ALLOWED_HOSTS` | – | Extra allowed host names (development only) |
| `MUVKA_TRUST_PROXY` | – | Trust `X-Forwarded-*` headers behind a reverse proxy |

## Repository Layout

```text
apps/
  web/            Next.js application: workspace UI, API routes, runtime host, i18n
packages/
  shared/         Cross-module Zod domain schemas and types
  db/             Drizzle ORM + better-sqlite3, migrations, per-project isolation
  agent/          Cache-first agent runtime and workflow router
  skills/         File-based creative skills, director styles, genre policies
  providers/      Text / image / video / speech provider adapters and capability profiles
  tasks/          Unified async task center: scheduling, cancel, retry, recovery
scripts/          Launcher, packaging and repository policy tooling
docs/             Architecture, engineering rules, product rules and design records
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and
[docs/dev-rules/repo-map.md](docs/dev-rules/repo-map.md) for a guided map of the code.

## Internationalization

The interface ships in English (default), Simplified Chinese and Japanese. Product terms are
governed by a shared glossary (`apps/web/src/lib/i18n/glossary.json`). Contributions that improve
translations are very welcome.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Development and release workflow](docs/DEVELOPMENT.md)
- [Project system notes](docs/PROJECT_SYSTEM.md)
- [Contributing](CONTRIBUTING.md) · [Governance](GOVERNANCE.md) · [Security policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

## Status

Muvka is under active development. The current focus is the local production workflow: story
adaptation, asset continuity, storyboard planning, task orchestration and installer packaging.
Expect rough edges and breaking changes between releases; see the [changelog](CHANGELOG.md).

## License

Muvka is **source-available** (not OSI-approved open source), released under the
[Muvka Source-Available License](LICENSE): the
[PolyForm Small Business License 1.0.0](https://polyformproject.org/licenses/small-business/1.0.0)
plus a short set of additional terms.

- **Free** for individuals, students, educators, non-profits, and companies or studios with no more
  than 8 people and no more than 100,000 USD annual revenue.
- **Any organization may evaluate** Muvka for up to 30 consecutive days.
- **Commercial license required** for larger studios and companies.
- **Your output is yours:** scripts, storyboards, images and videos you create belong to you.

Read the [plain-language FAQ](LICENSING.md) for details. Third-party components keep their own licenses
([NOTICE](NOTICE)). "Muvka" and "幕咔" are marks of the project owner ([TRADEMARKS.md](TRADEMARKS.md)).
Contributions are accepted under the [CLA](CLA.md).
