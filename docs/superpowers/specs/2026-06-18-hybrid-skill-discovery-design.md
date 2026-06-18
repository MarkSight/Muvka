# Hybrid Skill Discovery Design

## Goal

Make every built-in skill discoverable by the model while preserving category-level routing that
can later become the only always-visible discovery layer.

The first release uses a hybrid mode:

- category overview metadata is always visible;
- leaf skill metadata is also always visible;
- invoking a category overview loads routing guidance but does not execute the domain task;
- the selected leaf skill remains the only source of task-specific instructions.

## Loading levels

The runtime keeps three disclosure levels:

1. **Discovery metadata**: skill name and trigger-oriented description in the frozen system prompt.
2. **Skill instructions**: the selected `SKILL.md` body loaded through `invoke_skill`.
3. **Bundled resources**: declared references, scripts, and assets loaded only when the selected
   skill instructions require them.

In hybrid mode, level 1 contains both category overviews and leaf skills. Levels 2 and 3 remain
on-demand.

## Skill hierarchy

The built-in library has two executable discovery levels:

- **Category overview**: a routing skill whose children are other skills.
- **Leaf skill**: a task skill that performs domain work.

Directory hierarchy is the source of truth. A category overview owns each descendant whose nearest
ancestor containing `SKILL.md` is that overview. A leaf skill must have exactly one direct category
owner in the built-in library.

The current categories are:

| Category | Routing scope |
|---|---|
| `novel-skills` | Story bible, chapter outline, chapter writing, chapter event extraction, and direct novel adaptation |
| `execution` | Script and production workflow execution from story skeleton through asset and storyboard generation |
| `story-skills` | Genre-specific narrative constraints and selection |
| `art-skills` | Visual style constraints and selection |
| `production-skills` | Reusable storyboard breakdown and visual prompt techniques |

## Model-facing catalog

The catalog contains every enabled skill that allows model invocation, including category
overviews. Being an overview no longer excludes a skill from the catalog.

Catalog descriptions must let the model decide whether to load the skill:

- Category descriptions identify the domain boundary and state that the skill is used to choose a
  more specific child skill when the correct child is uncertain.
- Leaf descriptions identify the concrete task, inputs, and common user intent that should trigger
  the skill.
- Descriptions do not duplicate the workflow contained in the body.

The system prompt explains the hybrid routing rule:

1. Invoke a leaf skill directly when its description clearly matches.
2. Invoke the narrowest relevant category overview when several leaf skills could match or the
   correct leaf is uncertain.
3. After an overview identifies a leaf, invoke that leaf before performing the domain task.
4. Do not treat an overview as task instructions.

## Category overview contract

Every category `SKILL.md` is a concise router. Its body contains:

1. **Boundary**: what belongs to this category and what does not.
2. **Child catalog**: every directly owned leaf skill with:
   - skill name;
   - concrete task;
   - positive triggers;
   - exclusion or nearby-skill distinction where ambiguity exists.
3. **Selection rules**: deterministic precedence for overlapping children.
4. **Routing output**: instruct the model to invoke the selected leaf skill and pass through the
   original task and relevant arguments.
5. **No direct execution rule**: prohibit completing the domain task from overview instructions.

Overview bodies remain routing documents. They must not copy leaf procedures, large examples, style
manuals, or production templates.

## Selection behavior

Direct leaf discovery is preferred when confidence is high. Category routing handles ambiguity
without forcing an extra invocation for obvious tasks.

Representative decisions:

- A request to extract structured chapter events selects `chapter-event-extraction` directly.
- A request to continue writing a chapter selects `novel-chapter-writing` directly.
- A broad request to develop a novel from an idea may load `novel-skills` to distinguish story
  bible, outline, chapter writing, adaptation, and event extraction.
- A request naming a specific visual style selects that style leaf directly.
- A request asking which visual treatment fits the project may load `art-skills` first.
- A request to create storyboard rows selects `storyboard-table`; a request about reusable
  shot-breakdown technique selects `storyboard-table-techniques`.

If multiple categories plausibly apply, the model may load more than one overview, but must invoke
only the leaf skills required by the task.

## Loader and runtime changes

`FileSkillSource.index()` will include enabled overview skills unless they explicitly disable model
invocation. The five built-in category overviews will permit model invocation.

The loader will expose hierarchy information through a catalog-building helper rather than making
the agent infer ownership from display paths. The helper will produce:

- overview entries;
- each overview's directly owned leaf entries;
- orphan leaf entries;
- duplicate or invalid ownership diagnostics.

The agent-facing interface remains `SkillSource.index()` plus `find()`. No new routing tool is
introduced. Both overview and leaf loading continue through `invoke_skill`.

## Validation invariants

Automated validation must enforce:

- every enabled built-in category overview appears in the model catalog;
- every enabled leaf appears in the model catalog in hybrid mode;
- every built-in leaf is owned by exactly one nearest overview;
- every child named by an overview exists and is model-invocable;
- every owned child is named by its overview;
- overview child catalogs contain no duplicates;
- overview instructions include the no-direct-execution and leaf-invocation requirements;
- all catalog entries appear in the generated system prompt;
- invoking every catalog entry loads non-empty instructions;
- every declared bundled resource remains readable;
- source and built library contents remain equivalent.

A category catalog that becomes stale must fail tests rather than silently reducing discoverability.

## Future pure progressive mode

The implementation must isolate catalog visibility policy from hierarchy discovery. A future mode
will change only which metadata enters the system prompt:

- hybrid: overviews plus leaves;
- progressive: overviews plus orphan leaves;
- flat fallback: leaves only.

Hierarchy, `invoke_skill`, resource loading, category contents, and validation remain shared. No
future migration should require moving skill directories or rewriting leaf skills.

## Documentation

Architecture documentation will describe:

- the three loading levels;
- hybrid routing behavior;
- category and leaf responsibilities;
- validation invariants;
- the future visibility-policy switch.

The changelog will record the reason for the change: category overviews become model-visible
routers so ambiguous requests can reliably reach the correct leaf without removing direct leaf
discovery.

## Scope boundaries

This change does not:

- redesign the skills management interface;
- add semantic search or embeddings;
- introduce automatic multi-skill workflow planning;
- rewrite leaf skill procedures;
- change enablement persistence;
- change user or project skill shadowing precedence;
- switch to pure progressive disclosure in this release.
