/**
 * Decides whether the chat scroll container should jump to the bottom.
 *
 * Two regressions this guards against:
 *  - On first render (mounting or switching to a conversation) scrollTop is 0,
 *    so the "near the bottom" distance check below would be huge and we'd leave
 *    the view pinned at the TOP — the user returns to a chat and sees its oldest
 *    message instead of the latest. First render must always jump to the bottom.
 *  - During streaming we must NOT hijack the scroll if the user has scrolled up
 *    to read earlier messages; only stick to the bottom when already near it.
 */
export function shouldStickToBottom(params: {
  firstRender: boolean;
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  /** how close to the bottom (px) still counts as "following along" */
  threshold?: number;
}): boolean {
  if (params.firstRender) return true;
  const distanceFromBottom = params.scrollHeight - params.scrollTop - params.clientHeight;
  return distanceFromBottom <= (params.threshold ?? 80);
}

/**
 * Distinguishes a real user scroll from the scroll event caused by our own
 * `scrollTo` call. The caller supplies the short-lived source marker from its
 * wheel/touch handler; this module stays independent of DOM events.
 */
export function isUserInitiatedScrollPause(params: {
  distanceFromBottom: number;
  threshold?: number;
  sourceIsProgrammatic: boolean;
}): boolean {
  if (params.sourceIsProgrammatic) return false;
  return params.distanceFromBottom > (params.threshold ?? 80);
}
