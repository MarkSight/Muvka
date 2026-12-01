<div align="center">

# Muvka

### From novel to finished short drama — in one local AI production studio.

Muvka turns long-form stories into serialized short dramas and comic videos. Import the text, and
carry the same characters, locations and style through every episode, from script to storyboard to
final video.

[![License: source-available](https://img.shields.io/badge/license-source--available-blue)](LICENSING.md)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)](#get-started)
[![Languages](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87%20%7C%20%E6%97%A5%E6%9C%AC%E8%AA%9E-orange)](#built-for-global-teams)

**English** · [简体中文](README.zh-CN.md) · [日本語](README.ja.md)

</div>

---

## Ship a series, not a pile of clips

Serialized short drama is a volume business. A single series means dozens of episodes, hundreds of
shots and the same cast of characters appearing again and again. Chat windows, prompt documents and
folders of renders cannot hold that together: faces drift between shots, settings are forgotten by
episode 30, and nobody knows which version was approved.

Muvka replaces that patchwork with one production workspace. Every stage leaves structured, reusable
production state behind, so your team spends its time on story and direction instead of copy-pasting
context.

## One pipeline, end to end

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

| Stage | What you get |
| --- | --- |
| **Story analysis** | Import a novel; chapters and key events are extracted and kept linked to the source text. |
| **Series planning** | A story skeleton and adaptation strategy, broken into an episode plan. |
| **Scripts** | Episode scripts that stay traceable to the original narrative. |
| **Direction** | Director plans, shooting plans and storyboard tables in one place. |
| **Assets** | Characters, locations, props, costumes and expressions managed as reusable versions. |
| **Video** | Video tracks generated from approved storyboards, with voice and audio. |
| **Delivery** | Review, assemble and export finished episodes. |

## Why teams choose Muvka

- **Consistent characters across the whole series.** Costumes, expressions, injuries, day or night
  and style rules are tracked as asset versions and carried into every later prompt.
- **Automatic production, with you in control.** Generated results are adopted, keyframes approved
  and delivery reviews passed by a deterministic policy, so work keeps moving without click-through.
  Switch to review mode for the whole project or for individual steps whenever you want to approve
  results yourself. Deletions and bulk-cost actions always ask first.
- **A production agent that knows your project.** One long-running agent handles scriptwriting,
  adaptation, directing, storyboarding, consistency checks, video prompting, voice binding and style
  control, reading the project state on demand instead of relying on a chat history.
- **Reliable long-running jobs.** A task center queues, de-duplicates, retries, cancels and recovers
  generation jobs after a restart, and ties each result back to the shot it belongs to.
- **Use the models you choose.** Connect OpenAI-compatible endpoints, self-hosted ComfyUI workflows
  and other image, video and speech services, then pick a model per task. Cost estimates are shown
  before batch runs.
- **Your work stays on your machine.** Projects, media and agent memory live in a local data
  folder. Outbound network access is restricted, and API keys are never written to logs or to the
  project.
- **You own what you create.** Scripts, storyboards, images and videos produced with Muvka belong to you.

## Built for global teams

The interface ships in **English, 简体中文 and 日本語**, with a shared terminology glossary and
matching Dark and Light themes.

## Get started

Requires Windows or macOS and Node.js 22.12 or newer.

```bash
git clone https://github.com/MarkSight/Muvka.git
cd Muvka
node scripts/muvka.mjs install
node scripts/muvka.mjs start-web      # opens http://127.0.0.1:4520
```

Then open **Settings → Model Connections**, add your text, image, video and speech models, and
import your first novel.

## Licensing

Muvka is source-available under the [Muvka Source-Available License](LICENSE).

| You are | Cost |
| --- | --- |
| An individual, student, educator or non-profit | **Free** |
| A studio or company of up to 8 people with up to 100,000 USD annual revenue | **Free** |
| Anyone evaluating Muvka | **Free for 30 days** |
| A larger studio, company or platform | **Commercial license** |

**Commercial licensing, studio plans and partnerships:** write to
[xieyikui699@gmail.com](mailto:xieyikui699@gmail.com) or use the
[Commercial license form](https://github.com/MarkSight/Muvka/issues/new?template=commercial_license.yml).
Full terms and a plain-language FAQ are in [LICENSING.md](LICENSING.md).

---

© 2026 AI-PROMAX Studio. "Muvka" and "幕咔" are marks of AI-PROMAX Studio.
