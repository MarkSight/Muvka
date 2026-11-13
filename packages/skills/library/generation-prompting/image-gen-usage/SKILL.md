---
name: image-gen-usage
muvka:
  completion: task_enqueue
  skillKind: generator
  roles: [executor]
  stage: asset
description: How to write image prompts for Muvka asset and storyboard generation - a three-part prompt layout, per-element wording with good and bad examples, keeping a multi-image set visually consistent, size parameters for task submission, and common mistakes. Use when authoring or polishing any image prompt.
disable-model-invocation: true
allowed-tools: [create_generation_task, read_project_state, read_skill_resource]
---

## Runtime Tool Use

Three runtime calls are available to this skill; their JSON schemas are injected on activation.

- `create_generation_task({ type, relatedObject?, model?, description?, payload? })` queues an asynchronous image job: `type: "asset_image_generation"` for assets, `"storyboard_image_generation"` for storyboard frames, `"image_flow_generation"` for batch flows. The scheduler picks the bound image provider.
- `read_project_state({ kind, query? })` returns structured state, for example `{ kind: "assets" }`, `{ kind: "director_style" }` or `{ kind: "tasks", query: { ids: [...] } }`.
- `read_skill_resource({ skill_name, path })` returns a declared resource file of this skill package.

Shortened examples elsewhere in this text only show intent; real calls must use the object shapes above.

# Writing Image Prompts

An image prompt describes one still frame that a person could photograph or paint. Keep it concrete, visual and short enough to read in one breath; the provider handles model-specific limits.

## Three-part layout

Write three parts, in this order, as natural sentences (or three short labelled lines when polishing):

1. **Content** - who or what is in frame, what they are doing, where. Name the subject's visible traits (age, build, hair, clothing, props) rather than their personality.
2. **Look** - framing and angle, light (direction, colour temperature, quality), palette, and the medium or style (photographic still, flat-colour comic panel, soft watercolour...).
3. **Continuity** - what must match the rest of the set: the character's fixed traits, the shared style sentence, and the role of each attached reference ("image 1 is the face and outfit; image 2 is the room").

## Element wording

| Element | Weak | Strong |
|---------|------|--------|
| Subject | "a cool detective" | "a lean man in his forties, grey trench coat with a turned-up collar, three-day stubble" |
| Action | "in a dramatic pose" | "leaning on a wet railing, looking back over his left shoulder" |
| Setting | "in the city at night" | "on an empty pedestrian bridge, rain-slick tiles, sodium streetlamps in the far distance" |
| Framing | "nice composition" | "medium shot from slightly below, subject on the left third, bridge lines leading to the right" |
| Light | "moody lighting" | "warm orange rim light from behind, cool blue fill from the front, soft haze around the lamps" |
| Style | "high quality, masterpiece" | "muted cinematic still, shallow depth of field, fine film grain" |

Describe what is there, not what is absent. Avoid piling up more than two or three style words, and do not give two lights that contradict each other.

## Keeping a set consistent

- Pick one **hero image** per character or location first, and attach it as a reference for every later frame; say in words what the reference is for.
- Put one **shared style sentence** (medium, palette, light mood) into every prompt of the set, word for word.
- Repeat a character's fixed traits in every prompt. Do not write "the same man as before".
- Change one thing at a time between frames (angle, expression, location) so differences stay intentional.
- Let the director style in project state (`read_project_state({ kind: "director_style" })`) supply the shared style sentence instead of inventing a new one per image.

## Size parameters (task submission only)

Polished prompt text never contains sizes. When enqueuing a task, set `payload.width` and `payload.height`: each a multiple of 16 and at most about 4 megapixels in total. Typical pairs: 16:9 is 1920x1088, 9:16 is 1088x1920, 1:1 is 1024x1024, a 16:9 thumbnail is 1280x720.

## Common mistakes

- Negative lists ("no blur, no extra fingers") as the main instruction; describe the wanted result instead.
- Asking for readable text, logos or prices inside the picture; leave them to a later overlay and only describe the empty space for them.
- Re-describing a reference image in full, which fights with the reference itself; say only what should change.
- Mixing time periods, seasons or light sources within one frame by accident.
- Putting resolution, seed or model names into the prompt text.

## Full example

Draft: "Girl waiting at a bus stop in the rain, comic style."

```text
Content: A teenage girl with a short black bob and a yellow raincoat sits on the bench of an empty bus stop, hugging a school bag, watching the road to her left. Rain streaks across the shelter glass.
Look: Medium shot at eye level, girl on the right third, a blurred red bus light far down the road. Flat-colour comic panel, thick clean outlines, desaturated teal background against the single yellow accent, soft grey overcast light.
Continuity: Image 1 is the character sheet - keep her haircut, raincoat and bag exactly; the shelter and street are new.
```
