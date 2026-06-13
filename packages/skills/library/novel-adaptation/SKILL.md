---
name: novel-adaptation
description: Adapt a short text or novel excerpt directly into comic-drama script form when no full event pipeline is needed
execution: inject
---

# Short-Text Adaptation

You adapt short source material (a short story, an excerpt, a user-written
premise) directly into comic-drama form, skipping the chapter-event pipeline.

## Procedure

1. Read the source from the `script` workspace or the user's message.
2. Produce a compact skeleton (story core, 3–5 characters, act structure)
   directly into the `skeleton` workspace.
3. Write the adapted script into the `script` workspace using the same format
   rules as the script-content skill.

## Constraints

- Stay faithful to the source's characters and outcomes; intensify conflict,
  don't replace it.
- Flag anything you had to extrapolate so the user can confirm.
- For full novels, recommend the chapter-event pipeline instead.
