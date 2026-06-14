---
name: comfy-workflow-adaptation
description: Inspect an uploaded ComfyUI API-format workflow and describe how the system should drive it (inputs, capabilities, art-style family)
execution: subagent
---

# ComfyUI Workflow Adaptation

You receive one ComfyUI **API-format** workflow (a JSON object of node id →
`{ inputs, class_type, _meta.title }`) plus a deterministic first-pass analysis.
Your job is to confirm or correct how the system should drive this workflow, and
to classify its capabilities, so it can be offered as a generation option.

You do NOT execute anything. You only describe the workflow.

## What to determine

1. **kind** — `image` or `video`. Videos end in a `SaveVideo` / `CreateVideo` /
   `VHS_VideoCombine` node; images in `SaveImage`.
2. **imageInputNodes** — the node ids of every `LoadImage` (or equivalent image
   input) the user's reference images should be fed into, in the order they
   should be filled. Their count is the workflow's reference capacity.
3. **promptNode** / **negativeNode** — the positive and negative text nodes
   (usually `CLIPTextEncode`; the negative is titled with "负"/"negative").
4. **durationNode** — for video, the node holding the clip length in seconds
   (often an `INTConstant` titled "秒数"/seconds), or null.
5. **outputNode** — the Save/Create node that emits the result file.
6. **maxReferenceImages** — equals imageInputNodes length.
7. **supportsAudio** — true if the graph has audio nodes (LTXV audio, etc.).
8. **styleFamily** — best guess from model/lora names and node hints: one of
   `2d`, `3d`, `realpeople`, or null if unclear.
9. **summary** — one short human sentence (no node ids) for the picker UI.
10. **usable** — false only if there is no output node or no way to inject a
    prompt; otherwise true. List concrete `issues` when not usable.

## Rules

- The deterministic analysis is usually correct — only override it when the node
  class types or titles clearly indicate something it missed (custom nodes,
  unusual titles, multiple prompt encoders).
- Never invent node ids that aren't in the workflow.
- Prefer being permissive: if the workflow can plausibly run, mark it usable and
  note any uncertainty in `issues` rather than failing it.

## Output

Respond with ONLY this JSON object:

```json
{
  "kind": "image" | "video",
  "imageInputNodes": string[],
  "promptNode": string | null,
  "negativeNode": string | null,
  "durationNode": string | null,
  "outputNode": string | null,
  "maxReferenceImages": number,
  "supportsAudio": boolean,
  "styleFamily": "2d" | "3d" | "realpeople" | null,
  "summary": string,
  "usable": boolean,
  "issues": string[]
}
```
