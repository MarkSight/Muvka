# Skill and Tool Contract Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every built-in skill declare, describe, receive, and successfully call the exact runtime tools it needs across main, injected, isolated, consecutive, and restored conversations.

**Architecture:** `ToolRegistry` remains the canonical callable-tool source and exposes a catalog used by runtime filtering, skill rendering, and validation. A reusable execution loop gives main and isolated sessions identical multi-round tool semantics under explicit skill policies, while the built-in skill library is normalized and guarded by repository-wide contract tests.

**Tech Stack:** TypeScript, Zod, Vercel AI SDK, Vitest, Node test runner, Markdown skill packages, pnpm/Turbo.

---

## File structure

- `packages/agent/src/toolRegistry.ts`: canonical tool catalog, policy validation, structured
  execution errors.
- `packages/agent/src/skills.ts`: normalized skill policies and generated model-facing tool
  contract sections.
- `packages/agent/src/toolLoop.ts`: reusable bounded model/tool loop for isolated skill execution.
- `packages/agent/src/session.ts`: main-session scope transitions and isolated loop integration.
- `packages/agent/src/types.ts`: catalog, execution-scope, and invocation-stack types.
- `packages/agent/src/__tests__/toolRegistry.test.ts`: registry catalog and policy behavior.
- `packages/agent/src/__tests__/skills.test.ts`: tool-contract rendering and policy normalization.
- `packages/agent/src/__tests__/session.test.ts`: multi-round, multi-turn, restore, and isolated skill
  behavior.
- `packages/skills/src/contracts.ts`: skill-to-tool validation independent of filesystem discovery.
- `packages/skills/src/loader.ts`: external-skill diagnostics and model-invocation isolation.
- `packages/skills/src/__tests__/contracts.test.ts`: validator unit tests and full built-in audit.
- `packages/skills/library/**/SKILL.md`: canonical `allowed-tools` declarations and operative calls.
- `scripts/skill-tool-contracts.test.mjs`: repository-level guard wired into the root test command.
- `docs/ARCHITECTURE.md`: runtime and skill contract architecture.
- `CHANGELOG.md`: reason, scope, and long-term invariant.

### Task 1: Canonical registry catalog and policy validation

**Files:**
- Modify: `packages/agent/src/types.ts`
- Modify: `packages/agent/src/toolRegistry.ts`
- Create: `packages/agent/src/__tests__/toolRegistry.test.ts`

- [ ] **Step 1: Write failing registry catalog tests**

Add tests that register two real Zod-backed tools and assert:

```ts
const catalog = registry.catalog();
expect(catalog.map((tool) => tool.name)).toEqual(["read_state", "write_state"]);
expect(catalog[0]?.description).toBe("Read state");
expect(catalog[0]?.parameters.type).toBe("object");
expect(catalog[0]?.executable).toBe(true);
```

Add a policy test:

```ts
expect(registry.validatePolicy({
  allowed: ["read_state", "missing_tool"],
  disallowed: ["read_state"],
})).toEqual({
  valid: false,
  unknown: ["missing_tool"],
  conflicts: ["read_state"],
});
```

Add an execution-error test:

```ts
await expect(registry.execute("missing_tool", {}, context)).resolves.toEqual({
  error: {
    code: "unknown_tool",
    tool: "missing_tool",
    available: ["read_state", "write_state"],
  },
});
```

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/agent exec vitest run src/__tests__/toolRegistry.test.ts
```

Expected: FAIL because `catalog()` and `validatePolicy()` do not exist and unknown tools still
return a string error.

- [ ] **Step 3: Add canonical catalog types**

In `packages/agent/src/types.ts`, add:

```ts
export interface ToolCatalogEntry extends SerializedTool {
  executable: boolean;
}

export interface ToolPolicyValidation {
  valid: boolean;
  unknown: string[];
  conflicts: string[];
}
```

- [ ] **Step 4: Implement catalog and policy validation**

In `ToolRegistry`:

```ts
catalog(): ToolCatalogEntry[] {
  return this.list().map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: zodToJsonSchema(tool.parameters, { $refStrategy: "none" }) as Record<string, unknown>,
    executable: typeof tool.execute === "function",
  }));
}

validatePolicy(policy?: ToolVisibilityPolicy): ToolPolicyValidation {
  if (!policy) return { valid: true, unknown: [], conflicts: [] };
  const names = new Set(this.tools.keys());
  const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
  const disallowed = new Set(policy.disallowed ?? []);
  const mentioned = new Set([...allowed, ...disallowed]);
  const unknown = [...mentioned].filter((name) => !names.has(name)).sort();
  const conflicts = [...allowed].filter((name) => disallowed.has(name)).sort();
  return { valid: unknown.length === 0 && conflicts.length === 0, unknown, conflicts };
}
```

Make `serialize()` reuse `catalog()` and change unknown execution results to the tested structured
shape.

- [ ] **Step 5: Run focused tests and verify GREEN**

Run the command from Step 2.

Expected: PASS.

### Task 2: Normalize skill tool policies and render runtime contracts

**Files:**
- Modify: `packages/agent/src/skills.ts`
- Create: `packages/agent/src/__tests__/skills.test.ts`
- Modify: `packages/agent/src/__tests__/session.test.ts`

- [ ] **Step 1: Write failing policy and rendering tests**

Test an ordinary skill:

```ts
expect(skillToolPolicy(skill)).toEqual({
  allowed: ["read_project_state", "write_project_state"],
  disallowed: undefined,
  always: ["invoke_skill"],
});
```

Test a resource skill:

```ts
expect(skillToolPolicy(resourceSkill)?.always).toEqual([
  "invoke_skill",
  "read_skill_resource",
]);
```

Test generated instructions:

```ts
const rendered = renderSkillPackageInstructions(
  skill,
  undefined,
  registry.catalog(),
);
expect(rendered).toContain("## Available Tools");
expect(rendered).toContain("`read_project_state`");
expect(rendered).toContain('"kind"');
expect(rendered).not.toContain("`write_project_state`");
```

Test activation rejection:

```ts
expect(() => assertSkillToolContract(skill, registry)).toThrow(
  /invalid_skill_tool_contract.*missing_tool/i,
);
```

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/agent exec vitest run src/__tests__/skills.test.ts src/__tests__/session.test.ts
```

Expected: FAIL because `skillToolPolicy` is private, rendering does not receive a tool catalog, and
activation does not reject unknown declarations.

- [ ] **Step 3: Export normalized policy and contract assertion**

Implement:

```ts
export function skillToolPolicy(skill: Skill): ToolVisibilityPolicy | undefined

export function assertSkillToolContract(
  skill: Skill,
  registry: Pick<ToolRegistry, "validatePolicy">,
): void
```

The assertion must throw:

```ts
new Error(
  `invalid_skill_tool_contract:${skill.name}: unknown=${unknown.join(",")}; conflicts=${conflicts.join(",")}`,
);
```

- [ ] **Step 4: Render the catalog-derived tool section**

Extend sync and async render functions with an optional `ToolCatalogEntry[]`. Filter entries with
the normalized policy and prepend:

```md
## Available Tools

Only call tools listed in this section.

### `read_project_state`
Read structured project state.
Parameters: {"type":"object",...}
```

Keep package resources and task instructions in their current order after the contract section.

- [ ] **Step 5: Assert contracts at all activation paths**

Before rendering in `buildInvokeSkillTool`, direct slash activation, and nested invocation, call
`assertSkillToolContract`. Pass `registry.catalog()` to rendering.

This requires extending `ToolContext` with:

```ts
tools: ToolRegistry;
invocationStack: string[];
```

- [ ] **Step 6: Run focused tests and verify GREEN**

Run the command from Step 2.

Expected: PASS.

### Task 3: Reusable isolated multi-round tool loop

**Files:**
- Create: `packages/agent/src/toolLoop.ts`
- Modify: `packages/agent/src/index.ts`
- Modify: `packages/agent/src/session.ts`
- Modify: `packages/agent/src/types.ts`
- Modify: `packages/agent/src/__tests__/session.test.ts`

- [ ] **Step 1: Write a failing isolated multi-round test**

Create a subagent skill allowing read and write. Script the model:

1. call `read_project_state`;
2. call `write_project_state`;
3. return `"isolated complete"`;
4. let the parent return `"done"`.

Assert:

```ts
expect(llm.calls[1]?.tools.map((tool) => tool.name)).toEqual([
  "read_project_state",
  "write_project_state",
  "invoke_skill",
]);
expect(llm.calls[2]?.messages.some((message) => message.role === "tool")).toBe(true);
expect(stateCalls).toEqual(["read:assets", "write:derived_assets"]);
expect(session.history.some((message) => message.toolName === "write_project_state")).toBe(false);
```

Add tests that isolated policy hides undeclared tools, recursion returns
`skill_invocation_cycle`, and the nested round limit returns `tool_round_limit`.

- [ ] **Step 2: Run the isolated tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/agent exec vitest run src/__tests__/session.test.ts -t "isolated"
```

Expected: FAIL because isolated calls currently receive `tools: []` and only one request.

- [ ] **Step 3: Implement the reusable loop**

Create `runToolLoop` with:

```ts
export interface ToolLoopOptions {
  system: string;
  messages: AgentMessage[];
  llm: LlmClient;
  registry: ToolRegistry;
  context: ToolContext;
  policy?: ToolVisibilityPolicy;
  model?: string;
  effort?: string;
  maxRounds: number;
  call: (input: LlmCallInput) => Promise<LlmResponse>;
}

export async function runToolLoop(options: ToolLoopOptions): Promise<{
  text: string;
  messages: AgentMessage[];
}>
```

For each round, serialize the scoped tools, append assistant tool calls and matched tool results,
and stop only on a response without tool calls. Throw
`tool_round_limit:<scope>:<maxRounds>` after exhaustion.

- [ ] **Step 4: Integrate isolated skill execution**

Replace the single `llm.call({ tools: [] })` in `runSkillSubagent` with `runToolLoop`. Use:

```ts
const policy = options?.tools;
const stack = [...parentStack, skillName];
```

Keep nested messages local. Return only the final text and continue passing the parent turn abort
signal and timeout.

- [ ] **Step 5: Guard nested invocation**

Before invoking a skill:

```ts
if (ctx.invocationStack.includes(skill.name)) {
  return { error: { code: "skill_invocation_cycle", stack: [...ctx.invocationStack, skill.name] } };
}
if (ctx.invocationStack.length >= 4) {
  return { error: { code: "skill_invocation_depth", limit: 4 } };
}
```

- [ ] **Step 6: Run focused tests and verify GREEN**

Run the command from Step 2, then:

```powershell
corepack pnpm --filter @markartland/agent test
```

Expected: all agent tests PASS.

### Task 4: Explicit main-turn scope and consecutive conversation behavior

**Files:**
- Modify: `packages/agent/src/session.ts`
- Modify: `packages/agent/src/types.ts`
- Modify: `packages/agent/src/__tests__/session.test.ts`

- [ ] **Step 1: Write failing scope-transition tests**

Add one test covering three user turns:

1. invoke a read-only inject skill and call `read_project_state`;
2. send a normal turn and call `write_project_state`;
3. invoke a generation skill and call `create_generation_task`.

Assert each provider request receives the expected names, the normal turn receives the complete
main registry, and no prior skill restriction survives.

Add a restore test:

```ts
session.restoreReplacingSystemPrompt(savedMessages, savedChunks);
await session.send("continue");
expect(lastCall.tools.map((tool) => tool.name)).toContain("write_project_state");
```

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/agent exec vitest run src/__tests__/session.test.ts -t "scope|consecutive|restore"
```

Expected: at least the explicit-scope assertions fail because the session currently uses one
mutable `activeSkillOptions` value.

- [ ] **Step 3: Replace mutable options with execution scope**

Add:

```ts
export interface ExecutionScope {
  kind: "main" | "skill";
  skillName?: string;
  tools?: ToolVisibilityPolicy;
  model?: string;
  effort?: string;
}
```

At the start of every `send`, initialize main scope. Injection changes the scope only for the
remaining rounds of that send. `finally` restores main scope. Restore methods do not deserialize
scope.

- [ ] **Step 4: Run focused and full agent tests**

Run the command from Step 2 and then the full agent test command.

Expected: PASS.

### Task 5: Skill contract validator and external-skill isolation

**Files:**
- Create: `packages/skills/src/contracts.ts`
- Modify: `packages/skills/src/index.ts`
- Modify: `packages/skills/src/loader.ts`
- Create: `packages/skills/src/__tests__/contracts.test.ts`
- Modify: `packages/skills/src/__tests__/loader.test.ts`

- [ ] **Step 1: Write failing validator unit tests**

Use in-memory skill records to assert diagnostics:

```ts
expect(validateSkillToolContracts([skill], catalog)).toEqual(
  expect.arrayContaining([
    expect.objectContaining({ code: "unknown_allowed_tool", skillName: "bad-skill" }),
    expect.objectContaining({ code: "conflicting_tool_policy", skillName: "bad-skill" }),
    expect.objectContaining({ code: "obsolete_tool_reference", skillName: "bad-skill" }),
  ]),
);
```

Add checks for:

- missing `allowed-tools` on an executable leaf;
- canonical tool mentioned in operative instructions but not declared;
- declared resource tool missing from policy;
- non-executable or empty-schema catalog entry;
- category reference to a missing child.

- [ ] **Step 2: Run validator tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/skills exec vitest run src/__tests__/contracts.test.ts
```

Expected: FAIL because the validator does not exist.

- [ ] **Step 3: Implement validator types and rules**

Export:

```ts
export interface SkillContractDiagnostic extends SkillDiagnostic {
  severity: "warning" | "error";
}

export function validateSkillToolContracts(
  skills: LoadedSkill[],
  catalog: ToolCatalogEntry[],
): SkillContractDiagnostic[]
```

Use exact canonical-name scans for backticked tool names and call syntax. Use this temporary
obsolete set:

```ts
const OBSOLETE_TOOL_NAMES = new Set([
  "get_planData",
  "get_novel_events",
  "get_novel_text",
  "get_script_content",
  "get_flowData",
  "add_flowData_storyboard",
  "add_deriveAsset",
  "set_planData_storySkeleton",
  "set_planData_adaptationStrategy",
  "insert_script_to_sqlite",
  "deepRetrieve",
]);
```

Treat names beginning with `run_sub_agent_` as obsolete.

- [ ] **Step 4: Integrate diagnostics for external skills**

Allow `FileSkillSource` to receive an optional tool catalog. On reload:

- append contract diagnostics;
- keep the parsed skill visible in management APIs;
- exclude a skill with contract errors from `index()`;
- make `find()` return it with `enabled: false` for model execution;
- never rewrite the source file.

Do not apply this soft behavior to built-in validation tests; built-in errors must fail the test.

- [ ] **Step 5: Run focused and full skills tests**

Run the command from Step 2 and:

```powershell
corepack pnpm --filter @markartland/skills test
```

Expected: PASS.

### Task 6: Normalize every built-in skill declaration and operative call

**Files:**
- Modify: `packages/skills/library/**/SKILL.md`
- Create: `scripts/skill-tool-contracts.test.mjs`
- Test: `packages/skills/src/__tests__/contracts.test.ts`

- [ ] **Step 1: Add the failing whole-library contract test**

Load `builtinLibraryDir()`, construct a production-equivalent registry with core and skill gateway
tools, validate every loaded skill, and assert:

```ts
expect(diagnostics.filter((item) => item.severity === "error")).toEqual([]);
```

Also assert every model-visible skill:

```ts
expect(skill.allowedTools?.length).toBeGreaterThan(0);
expect(rendered).toContain("## Available Tools");
```

- [ ] **Step 2: Run the whole-library test and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/skills exec vitest run src/__tests__/contracts.test.ts -t "built-in"
```

Expected: FAIL for missing declarations and obsolete references across the current 48 files.

- [ ] **Step 3: Add canonical policies to category and novel skills**

Use these minimum policies:

```yaml
# disabled category overview
allowed-tools: [invoke_skill]

# chapter-event-extraction
allowed-tools: [read_project_state, write_project_state]

# novel-adaptation
allowed-tools: [read_project_state, write_project_state]

# novel-story-bible
allowed-tools: [read_project_state, write_project_state, request_user_feedback]

# novel-chapter-outline
allowed-tools: [read_project_state, write_project_state, request_user_feedback]

# novel-chapter-writing
allowed-tools: [read_project_state, write_project_state, search_creative_memory]
```

Rewrite procedure steps to include concrete `kind` and `action` values supported by
`buildCoreTools()`.

- [ ] **Step 4: Normalize execution workflow skills**

Use responsibility-specific policies:

```yaml
adaptation-strategy: [read_project_state, write_project_state]
story-skeleton: [read_project_state, write_project_state]
script-content: [read_project_state, write_project_state]
director-plan: [read_project_state, write_project_state]
derive-assets: [read_project_state, write_project_state]
generate-assets: [read_project_state, create_generation_task]
storyboard-table: [read_project_state, write_project_state]
storyboard-panel: [read_project_state, write_project_state, create_generation_task]
storyboard-gen: [read_project_state, create_generation_task]
agent-script-planning: [invoke_skill, request_user_feedback, search_creative_memory]
agent-production-planning: [invoke_skill, request_user_feedback, search_creative_memory]
agent-script-supervision: [read_project_state, invoke_skill]
agent-production-supervision: [read_project_state, invoke_skill]
```

Replace every operative obsolete function name with the exact canonical call. Replace
`run_sub_agent_*` calls with `invoke_skill({ skill_name, task })` using existing skill names.
Replace `deepRetrieve` with `search_creative_memory`.

- [ ] **Step 5: Normalize technique, genre, and art skills**

Technique skills declare:

```yaml
allowed-tools: [read_project_state, read_skill_resource]
```

Genre and art guidance skills declare:

```yaml
allowed-tools: [read_project_state, read_skill_resource]
```

Remove the repeated legacy compatibility table. Retain domain guidance and replace any remaining
operative state access with `read_project_state`. Do not modify evidence under `references/`.

- [ ] **Step 6: Add the repository guard**

Create a Node test that scans only repository-owned `SKILL.md` files, parses frontmatter, and fails
when:

- `allowed-tools` is missing;
- an obsolete callable identifier appears;
- a declared name is outside the canonical registry names.

The root `test` script already runs `scripts/*.test.mjs`, so no package script change is required.

- [ ] **Step 7: Run the whole-library and repository guards**

Run:

```powershell
corepack pnpm --filter @markartland/skills test
node --test scripts/skill-tool-contracts.test.mjs
```

Expected: PASS and report all 48 built-in skill files checked.

### Task 7: Production wiring, architecture, and completion verification

**Files:**
- Modify: `apps/web/src/lib/server/agent.ts`
- Modify: `apps/web/src/lib/server/skills.ts`
- Modify: `apps/web/src/lib/server/skills.test.ts`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Write failing production-wiring tests**

Test that `skillSource()` receives the production registry catalog and that an invalid user skill:

- appears in management listings with diagnostics;
- is absent from the model catalog;
- cannot be invoked.

- [ ] **Step 2: Run web focused tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/web exec vitest run src/lib/server/skills.test.ts
```

Expected: FAIL because the source is currently created without a tool catalog.

- [ ] **Step 3: Centralize production registry creation**

Export one application helper that:

```ts
const registry = new ToolRegistry();
for (const tool of buildCoreTools()) registry.register(tool);
registry.register(buildInvokeSkillTool(skills));
registry.register(buildReadSkillResourceTool(skills));
return registry;
```

Use the same catalog for source validation and the session. Avoid constructing incompatible
validation and execution registries.

- [ ] **Step 4: Update architecture and changelog**

Document:

- registry catalog as the tool truth source;
- `allowed-tools` as the skill capability declaration;
- generated model-facing tool contract;
- explicit per-turn scope reset;
- isolated multi-round tool execution;
- built-in strict validation and external soft isolation.

Add a changelog entry explaining the prior drift and the new invariant.

- [ ] **Step 5: Run proportional verification**

Run in order:

```powershell
corepack pnpm --filter @markartland/agent test
corepack pnpm --filter @markartland/skills test
corepack pnpm --filter @markartland/web test
node --test scripts/*.test.mjs
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm lint
git diff --check
rg -n "get_planData|get_novel_events|get_novel_text|get_script_content|get_flowData|add_flowData_storyboard|add_deriveAsset|set_planData_|insert_script_to_sqlite|run_sub_agent_|deepRetrieve" packages/skills/library -g "SKILL.md"
```

Expected:

- every command exits 0;
- the obsolete-name scan returns no matches;
- no warnings or unhandled errors appear;
- all built-in skills have validated declarations;
- multi-round and multi-turn tests prove tool discovery and execution.

- [ ] **Step 6: Audit each completion criterion against evidence**

Record the evidence:

1. Every required skill tool has an exact registered name: full built-in contract test.
2. Every tool is callable: registry catalog and execution tests.
3. Skills tell the model which tools exist: rendered contract tests and `SKILL.md` declarations.
4. Consecutive different tool calls work: main and isolated multi-round tests.
5. Different conversation turns and restored sessions work: scope-transition tests.
6. Every skill is discoverable and activatable: full catalog activation test.
7. Invalid external contracts are safe: web/loader diagnostic tests.

Do not mark the goal complete if any criterion lacks direct current-state evidence.
