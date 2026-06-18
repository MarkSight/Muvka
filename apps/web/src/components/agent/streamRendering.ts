/**
 * Keep chat streaming cheap enough that the rest of the workspace stays usable.
 * The provider may emit many tiny deltas per second; without throttling, each
 * delta re-renders the conversation and reparses Markdown/GFM tables.
 */
export const CHAT_STREAM_THROTTLE_MS = 120;

export function shouldRenderMarkdownForTextPart({
  live,
  lastGroup,
}: {
  live: boolean;
  lastGroup: boolean;
}): boolean {
  return !(live && lastGroup);
}

export function shouldShowThinkingStatus({
  streaming,
  lastRole,
}: {
  streaming: boolean;
  lastRole?: string;
}): boolean {
  // Only show "thinking" spinner while streaming AND before the model has
  // emitted any content for the current turn (i.e. the last visible message
  // is still the user's prompt, not an assistant reply).
  return streaming && lastRole !== "assistant";
}
