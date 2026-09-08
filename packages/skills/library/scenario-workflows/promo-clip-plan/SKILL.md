# production_v1: keep

---
name: promo-clip-plan
description: Append one or more schema-valid game promotion clip recipes to the project clip plan without replacing existing rows.
metadata:
  budget: one or more structured ClipBrief rows per invocation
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

- `read_project_state({ kind, query? })` reads the project brief, world bible, promotion strategy, and existing clip plan.
- `write_project_state({ kind, action, data })` writes structured project state.
- `read_skill_resource({ skill_name, path })` reads a declared bundled resource path from this skill package.

## Execution contract

1. Read the project brief or world bible, the promotion strategy, and the existing `clip_plan` workspace, using at most one read per state kind.
2. Produce exactly the requested number of independent clip recipes. Keep existing rows unchanged and do not invent references to unavailable assets. If a state read is empty or unavailable, use the task brief and a minimal valid row; do not read it again.
3. Write the recipes immediately, once, with:
   `write_project_state({ kind: "script_workspace", action: "upsert", data: { kind: "clip_plan", content, structured: { rows } } })`.
4. Stop after a successful write. Do not make another read call, do not emit a prose-only answer, and do not write `script_episode`, `script_episodes`, or any production workspace for this task.

## ClipBrief row contract

Every item in `structured.rows` must be a complete JSON object with only these fields:

- `id`, `title`, `narrativeStyleId`, `sceneStyleId`, `hookType`, `durationSec`, `aspects`, `castAssetIds`, `sceneAssetIds`, `newSettingNote`, `cta`, and `status`.
- Use a unique non-empty `id` and title for each new row. The application handles collisions by suffixing the new row.
- `durationSec` is a positive integer. `aspects` must contain one or more of `16:9`, `9:16`, or `1:1`.
- `castAssetIds` and `sceneAssetIds` are arrays. Use only asset ids read from project state; use an empty array when the recipe intentionally relies on generated visuals.
- `status` must be `draft`.
- `purpose` is optional. If present, use a supported purpose and satisfy its gameplay-proof requirements. Do not add optional proof fields unless their asset id and timing are present in project state.
- `cta` is a concise call to action string. Do not ask a visual model to render readable words or logos inside a frame.

The `content` field is a short human-readable explanation of the rows. The structured rows are authoritative. Do not add a model prompt field or markdown code fences inside `structured`.

## Self-check

- The row count is exactly the requested count, excluding rows already present.
- Every row passes the ClipBrief schema and has at least one aspect.
- Existing rows are not copied into the generated output.
- No write targets `script_episode`; this skill owns only the project-level `clip_plan` workspace.
