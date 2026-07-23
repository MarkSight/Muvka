---
name: novel-skills
description: Novel skill pack overview
allowed-tools: [invoke_skill]
execution: inject
disable-model-invocation: true
---

## Runtime Tool Use

Use only the canonical runtime calls below. The runtime injects their current JSON schemas when this skill is activated.
- `invoke_skill({ skill_name, task, arguments? })` activates an existing specialized skill.

Any abbreviated examples later in this document describe intent only; issue the actual call with the exact object schema above.

# Novel Skills

This package keeps MarkArtLand's novel-specific workflow skills together as child skills. They cover the full novel-to-script pipeline: story bible, chapter outline, chapter writing, event extraction, and short-text adaptation.

## Members (5)

| 技能 | 职责 |
|------|------|
| novel-story-bible | 小说世界观/人物设定集 |
| novel-chapter-outline | 章节大纲规划 |
| novel-chapter-writing | 章节内容写作 |
| chapter-event-extraction | 章节事件表提取 |
| novel-adaptation | 短文直接改编（跳过事件管线） |
