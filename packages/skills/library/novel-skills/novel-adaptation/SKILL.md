---
name: novel-adaptation
description: Adapt a short text or novel excerpt directly into comic-drama script form when no full event pipeline is needed
allowed-tools: [read_project_state, write_project_state]
execution: inject
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.

- `read_project_state({ kind, query? })` reads structured project state. Choose a supported `kind` and pass scope identifiers in `query`.
- `write_project_state({ kind, action, data })` writes structured project state. Use `action` = `create`, `update`, `replace`, `delete`, `link`, `unlink`, `reorder`, or `upsert`.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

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
