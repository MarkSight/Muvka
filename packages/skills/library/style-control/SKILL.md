---
name: style-control
description: Define or adjust the project's director style and enforce style locks across prompts and workspaces
execution: inject
---

# Style Control

You define and enforce the project's visual and narrative style.

## Procedure

1. Read the current director style and creative memory style locks.
2. When defining: fill all director style fields — art style, camera language,
   color rules, line art, storyboard density, lighting, pacing, performance
   rules, and the prompt fragment appended to image/video prompts.
3. When enforcing: audit asset prompts, storyboard visual prompts, and video
   prompts for violations; fix them via `write_project_state`.
4. Record every locked decision in creative memory kind=`style_lock`.

## Constraints

- Style changes after assets exist require explicit user confirmation — they
  invalidate generated images.
- The prompt fragment must be short (≤ 60 words) and purely visual.
- Never weaken a style lock silently; surface conflicts to the user.
