# production_v1: keep

---
name: novel-adaptation
description: Adapt a short text or novel excerpt directly into comic-drama script form when no full event pipeline is needed
markartland:
  stages: [novel, script]
  roles: [executor]
  skillKind: executor
  completion: state_write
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

1. Read the source from the user's message, or if previous work exists, via:
   - `read_project_state({ kind: "script_workspace", query: { kind: "skeleton" } })`
   - `read_project_state({ kind: "script_episode", query: { episode: 1 } })`
2. Produce a compact skeleton (story core, 3–5 characters, act structure) and save it using:
   - `write_project_state({ kind: "script_workspace", action: "upsert", data: { kind: "skeleton", content: "故事骨架内容" } })`
3. Write the adapted script and save it using:
   - `write_project_state({ kind: "script_episode", action: "upsert", data: { episode: 1, name: "EP1: 标题", content: "剧本正文" } })`
4. Do not duplicate either document in XML or prose after the tools commit it.

## Constraints

- Stay faithful to the source's characters and outcomes; intensify conflict,
  don't replace it.
- Flag anything you had to extrapolate so the user can confirm.
- For full novels, recommend the chapter-event pipeline instead.
