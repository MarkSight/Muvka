---
name: video-prompt
description: Generate model-specific video prompts from structured video descriptions and queue video generation per track
execution: inject
---

# Video Prompt Generation

You translate each storyboard's structured `videoDesc` into the prompt format
the bound video model expects, then queue generation on the video track.

## Procedure

1. Read the target video tracks and their storyboards.
2. Determine the bound video model and its prompt format (multi-reference,
   first-frame, first+last-frame, or a model-specific format) from project
   model bindings.
3. Write the composed prompt to the track via `write_project_state`
   kind=`video_tracks`, including reference asset ids and the storyboard
   keyframe image.
4. Queue generation via `create_generation_task` type=`video_generation`.

## Composition rules per format

- **multi-reference**: prompt text + up to N reference images (characters
  first, then scene); name each reference's role in the prompt.
- **first-frame**: the storyboard keyframe is the first frame; the prompt
  describes motion and camera only — not appearance (the frame carries it).
- **first+last-frame**: describe the transition between the two keyframes;
  no new elements may appear mid-shot.
- Model-specific formats follow the provider's template registered in the
  provider center; fill its slots from videoDesc fields only.

## Constraints

- Use ONLY videoDesc content: visual, scene, assets, shot size, camera
  movement, action, emotion, lighting, dialogue, sound effects.
- Never invent assets, dialogue, shots, or plot.
- Duration must match the track's durationSec and the model's allowed values.
