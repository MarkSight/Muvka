---
name: scenario-workflows
description: Brief-sourced scenario workflow skill collection (video course, ad series, game video)
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Scenario Workflow Skills

Planning and unit-script skills for the brief-sourced scenarios. They occupy the
same `workflow_skill` slots as the comic-drama executors (`skeleton`,
`strategy`, `episode_script`) but are selected by `projectType`, so a course, an
ad campaign and a game video each write their own kind of document into the same
project-level and per-episode workspaces.

Every pack here is host-routed (`disable-model-invocation: true`): the skill
routing matrix picks it from the target and the project type, which keeps the
model-visible skill index — and therefore the frozen system prompt — unchanged.
