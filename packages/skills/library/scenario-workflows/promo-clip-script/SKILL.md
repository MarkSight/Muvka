# production_v1: keep

---
name: promo-clip-script
description: Write one shootable game promotion clip script with independent hook variants, a three-second promise, gameplay proof, deterministic overlays, and independent aspect notes.
metadata:
  budget: one structured clip script per invocation
markartland:
  stage: script
  roles: [executor]
  skillKind: executor
  completion: state_write
allowed-tools: [read_project_state, write_project_state, read_skill_resource]
required-tools: [write_project_state]
execution: subagent
completion: tool_commit
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads the project brief, world bible, strategy, and existing clip records.
- `write_project_state({ kind, action, data })` writes the structured script workspace or one clip script.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

## Execution contract

1. Read the project brief, the world bible, the promotion strategy, and the selected clip recipe.
2. Produce exactly one independent clip script. Do not create a prompt, invent a new asset, or continue another clip's plot.
3. Validate every beat against the selected duration, aspect notes, available assets, and the single experiment axis.
4. Write the result once with `write_project_state({ kind: "script_episode", action: "upsert", data: { episode, name, content } })`.
5. Stop after a successful write; do not emit a duplicate copy of the script outside the tool result.

## Required structure

### Hook · 0–3 seconds

Use one shot and exactly one hook form: movement first, an unexpected visual, or a tight subject frame. A logo-only card is not a hook. State the subject, visible action, camera movement, and sound anchor.

### Body · 3 seconds to the final 4 seconds

Use 2–5 shots. Every shot states `shotSize`, `cameraMovement`, character or subject, scene, action, and sound effect. Use only assets and gameplay evidence named in the project state. Keep the causal chain visible: player action → system response → visible result.

### Payoff · final 3–4 seconds

Use 1–2 shots. Resolve the hook with the game name, platform, or call to action as a later deterministic overlay target; never ask a visual model to draw readable words or logos inside the frame.

Also include:

- `muteReadable`: one sentence explaining what remains clear with sound removed.
- `audioDirection`: synchronized dialogue, ambience, and effects; do not add a music bed when the project uses generated sync audio.
- `aspectNotes`: separate composition notes for `16:9` and `9:16`; vertical is a re-blocked composition, not a crop of the horizontal frame.
- `hookVariants[]`: at least one independent hook candidate, each with a stable `id`, a `summary`, and `independent: true`. Each candidate must be shootable without another clip.
- `gameplayProofBeat`: the exact beat where the mechanic is proven and the `assetId` that supplies that proof.
- `hookPromise` and `promiseFulfilledAtSec`: state the promise made in the first three seconds and the timestamp where gameplay visibly fulfills it.
- `overlayText[]`: deterministic overlay-layer inputs with `text: { zh, en }`, `startSec`, and `endSec`. Both locale strings are required; these are handed to the composition layer, and no machine translation fallback is allowed. Never ask the visual engine to draw readable words or logos in the frame.
- `cta: { zh, en }`: the deterministic end-card call to action, with both locale strings required.

The structured result must contain `hook`, `body`, `payoff`, `muteReadable`, `audioDirection`, `aspectNotes`, `hookVariants`, `gameplayProofBeat`, `hookPromise`, `promiseFulfilledAtSec`, `overlayText`, and `cta`. Do not add a model `prompt` field.

## Self-check

- The first three seconds have one visual hook and one shot.
- The body has 2–5 complete shots with explicit actions and effects.
- The payoff has 1–2 shots and a deterministic overlay target, not in-frame text instructions.
- The script is independently shootable and does not rely on a neighboring clip.
- The two aspect notes preserve subject priority and safe placement independently.
