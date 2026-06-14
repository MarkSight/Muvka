# MarkArtLand

A local, cache-first AI comic-drama creation agent workspace. From novel import through event
extraction, script planning, adaptation, asset generation, and storyboarding to video generation —
driven by one main agent, a library of file-based creative skills, and structured project state.

## Highlights

- **One main agent, frozen prompt.** The system prompt is built once per project session and never
  mutates — work titles, character settings, style parameters, and model switches all flow through
  session context and tools, so the provider prefix cache stays hot (double cache markers +
  Insert-then-Compress + idle pre-warming).
- **Skills, not tool bloat.** A minimal core toolset (~7 tools); scriptwriting, adaptation,
  director planning, storyboarding, video prompts, voice binding, and style control are markdown
  `SKILL.md` files invoked via a single `invoke_skill` meta-tool, inline or in an isolated
  subagent.
- **Chapter-event-driven workflow.** Chapters become structured events (characters, core event,
  main-plot relevance, information density, duration, emotional intensity, adaptation value) that
  feed three fixed script workspaces (skeleton / strategy / script) and five fixed production
  workspaces (shooting plan / asset list / storyboard table / storyboard panel / video tracks).
- **Asset center with derived versions.** Characters, scenes, props, clips, audio — with outfit /
  expression / injury / age / day-night / damage variations as independent derived assets for
  character consistency and shot continuity.
- **Structured video descriptions → model-specific prompts.** Multi-reference, first-frame,
  first+last-frame, Seedance 2.0, and Wan 2.6 single-image formats, built by pure reformatters
  that never invent assets, dialogue, shots, or plot.
- **Unified task center.** Every extraction/generation/export job is a polled, retryable task,
  executed by registered workers (event/asset extraction via the text model, image/video
  generation via async-job providers, voice binding, video prompt building).
- **Agent chat panel.** A collapsible right-side panel on the Novel / Script / Production pages
  streams agent turns (Vercel AI SDK data-stream protocol): live reasoning that auto-collapses,
  folded tool steps, image/video/audio attachments, and `@`-mentions of chapters, workspaces, and
  assets. Structured outputs the agent writes are synced into the page in real time.
- **Token tracking & billing.** Every text/image/video/TTS call lands in a unified usage table
  with cache-aware cost estimation; the chat panel shows cache hits / tokens / cost above the
  input, and Settings → Usage has project-level and global dashboards (dot-matrix daily activity,
  per-service and per-model API detail).
- **Declarative provider center.** Text/image/video/TTS providers are Zod-validated data with a
  closed set of transports — no arbitrary vendor code execution. Built-in connections include
  Claude, DeepSeek, Kimi, OpenRouter, any OpenAI-compatible endpoint, **LM Studio** (local), and
  **ComfyUI** with multiple workflow API files; sidebar indicators show live connection status.
- **Unified settings popup.** One entry point with internal section navigation: project-bound
  comic-drama settings · model connections · model services (two-level model selection) · agent
  orchestration. A system-level Skills page lets you view, edit, create, and enable/disable the
  45+ built-in creative skills.
- **Local multi-user, project isolation, i18n (en / zh / ja).**

## Getting started

One-click setup on macOS:

```bash
./install.command
./start.command          # Web app on http://localhost:4520
./start-desktop.command  # Web dev server + Electron shell
```

The same entry points are available for terminal use:

```bash
./scripts/install.sh
./scripts/start-web.sh
./scripts/start-desktop.sh
```

Windows setup:

```powershell
.\install.cmd
.\start-web.cmd      # Web app on http://localhost:4520
.\start-desktop.cmd  # Web dev server + Electron shell
```

Manual setup:

```bash
pnpm install
pnpm --filter @markartland/db generate   # generate SQL migrations (already committed)
pnpm build                               # build all packages + apps
pnpm --filter @markartland/web dev       # UI on http://localhost:4520
```

Desktop shell (after `pnpm build`):

```bash
pnpm --filter @markartland/desktop dev
```

Data lives in `~/.markartland` (override with `MARKARTLAND_DATA_DIR`). Sign in with any
username/password — local accounts are created on first sign-in.

Then open **Providers**, enable a text provider (Claude / DeepSeek / Kimi / OpenRouter / any
OpenAI-compatible endpoint) and add your API key. The **Agent** tab is live from that point on.

## Layout

```
apps/web        Next.js UI + API + agent host (port 4520)
apps/desktop    Electron shell
packages/
  shared        Zod domain schemas
  db            Drizzle ORM + better-sqlite3 (migrations in packages/db/drizzle)
  agent         Cache-first agent runtime (frozen prompt, cache markers, compression)
  skills        SKILL.md loader + creative skill library + style/genre libraries
  providers     Provider/model adaptation center + video prompt builders
  tasks         Unified async task center
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Tests

```bash
pnpm test   # 27 unit tests: agent cache/compression/skills, prompt builders, task center
```
