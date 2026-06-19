/**
 * Per-conversation draft (unsent input) sync logic.
 *
 * The bug this replaces: drafts were keyed on the conversation, but on a key
 * change (switching conversations / new chat) the old effect could persist the
 * PREVIOUS conversation's input under the NEW key and never restore the new
 * conversation's own draft — so unsent text appeared to vanish on switch.
 *
 * Rule, made explicit and testable here:
 *  - When the key changes, the input box must show the NEW conversation's draft
 *    (its saved value, or empty). We never carry the old input across keys.
 *  - When the key is unchanged, persist the current input (or clear when empty).
 *
 * The function is pure; the caller performs the single resulting side effect.
 */
export type DraftAction =
  | { type: "restore"; value: string }
  | { type: "save"; value: string }
  | { type: "clear" }
  | { type: "none" };

export function draftSync(params: {
  /** true when the draft key differs from the one seen on the previous run */
  keyChanged: boolean;
  /** localStorage value for the CURRENT key (null when absent) */
  saved: string | null;
  /** the input box's current value */
  input: string;
}): DraftAction {
  if (params.keyChanged) {
    // Switched conversation: reflect the new conversation's own draft, never the
    // input left over from the previous one. Restoring "" clears a stale box.
    const value = params.saved ?? "";
    if (value === params.input) return { type: "none" };
    return { type: "restore", value };
  }
  if (params.input) return { type: "save", value: params.input };
  return { type: "clear" };
}
