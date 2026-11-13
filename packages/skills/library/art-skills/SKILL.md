---
name: art-skills
description: Visual style skill collection
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Art Skills

Visual style skills used by image and production workflows. Each pack defines a complete art direction: style genes, color palette, lighting rules, prompt templates, and forbidden elements. Activated by the routing matrix based on the project's `director_style`.

## Members (11)

**2D 风格**：style-2-d-90s-japanese-anime、style-2-d-chinese-guofeng、style-2-d-flat-design、style-2-d-mature-urban-romance

**3D 风格**：style-3-d-anime-render、style-3-d-chinese-traditional、style-3-d-clay-stopmotion、style-3-d-guofeng-cyber

**真人风格**：style-realpeople-ancient-chinese、style-realpeople-modern-city、style-realpeople-urban-modern
