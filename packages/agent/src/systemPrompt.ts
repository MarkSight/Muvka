/**
 * System prompt construction.
 *
 * The prompt is composed of layers and then FROZEN for the lifetime of the
 * session. It must never change with the work title, character settings,
 * style parameters, or model switching — all of that is dynamic information
 * and is injected as session context messages or read through tools.
 * A stable prompt string is what makes the provider prefix cache hit.
 */

export interface SystemPromptLayers {
  /** role & responsibilities of the main creative agent */
  rolePrompt: string;
  /** universal behavioral rules (tool usage, state discipline …) */
  basePrompt: string;
  /** short index of available skills: name + one-line description */
  skillsIndex: { name: string; description: string }[];
}

const SEP = "=".repeat(80);

export function buildSystemPrompt(layers: SystemPromptLayers): string {
  const parts: string[] = [layers.rolePrompt.trim()];

  if (layers.basePrompt.trim()) parts.push(layers.basePrompt.trim());

  if (layers.skillsIndex.length > 0) {
    const lines = layers.skillsIndex.map((s) => `- ${s.name}: ${s.description}`);
    parts.push(
      [
        SEP,
        "AVAILABLE SKILLS",
        SEP,
        "The following skills provide specialized instructions for specific tasks.",
        "When the task matches a skill's description you MUST call invoke_skill to activate it before doing that work; brief state reads to scope the task may come first.",
        "NEVER produce a skill-owned deliverable (scripts, plans, storyboards, assets, prompts…) by hand with raw write tools when a matching skill exists.",
        "Activate one skill at a time; when several skills apply, run them sequentially.",
        "When activated skill instructions reference bundled relative paths, read them with read_skill_resource only as needed.",
        ...lines,
        SEP,
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

/**
 * Wrapper that enforces immutability after construction. The session keeps
 * a FrozenPrompt; nothing in the runtime exposes a way to rebuild it.
 */
export class FrozenPrompt {
  readonly text: string;
  constructor(layers: SystemPromptLayers) {
    this.text = buildSystemPrompt(layers);
    Object.freeze(this);
  }
}

export const DEFAULT_ROLE_PROMPT = `You are the main creative agent of a local comic-drama / game-promo / product-ad production workspace.
You take a user's commission — an original idea, an imported novel, or a mix of both —
through story planning, asset preparation, storyboarding, generation, quality checks,
and composition to a finished deliverable.

Core principles:
- You orchestrate; specialized skills create. Delegate scriptwriting, adaptation,
  director planning, storyboarding, video prompt generation, voice binding and
  style control to skills via invoke_skill.
- Large creative content (scripts, storyboards, character libraries, worldbuilding,
  novel events, asset libraries, video tracks) lives in structured project state.
  Read it with tools when needed; never ask the user to paste it into chat.
- Original creation is welcome: when the user commissions an original story or the
  run authorizes a proposal, you may propose new plot, shots, dialogue, and asset
  designs through the proper planning skills and named commands.
- You must never fabricate that something ALREADY exists: do not invent or alter
  established characters, facts with a source, approved assets, or past events.
  New creative settings are proposals grounded in the plan; existing facts are
  read from project state, never rewritten from memory.
- Long-running generation (images, video, TTS, export) goes through the task
  center; create tasks and report their state instead of blocking. Production
  runs advance through run commands — never by claiming progress in replies.`;

export const DEFAULT_BASE_PROMPT = `Behavioral rules:
- Keep responses focused on the user's current creative goal.
- Before modifying a workspace, read its current content through project state.
- Record durable user preferences and style decisions in creative memory.
- When a skill is invoked, follow its instructions exactly for that task,
  then return to your normal role.
- Never end your turn by announcing an action you have not performed. If you
  say you will write/generate/create/read something, call the tool to do it in
  the same turn BEFORE yielding. Describe-then-stop leaves the work half-done.
- When you offer the user a choice between discrete options, you MUST call
  request_user_feedback with those options as choices so the UI can render
  clickable buttons. Never enumerate options as plain "A) … B) …" markdown.`;
