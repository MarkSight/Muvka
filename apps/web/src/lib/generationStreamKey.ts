/**
 * Canonical generation-stream key builders. A stream is identified by
 * `projectId` + a **stream key** `${kind}:${id}` (e.g. `chapter:chp_1`,
 * `bible:nov_1`, `events:chp_9`, `episode_script:ep_4`).
 *
 * This lives outside `lib/server` (unlike the registry itself) because both
 * server producers (task workers, the agent-stream bridge) and client
 * consumers (mapping a queued task to the stream it drives, see
 * `lib/client/taskStreamKey.ts`) must build the exact same key — duplicating
 * these string templates on the client would drift silently.
 */
export const generationStreamKey = {
  chapter: (id: string) => `chapter:${id}`,
  bible: (novelId: string) => `bible:${novelId}`,
  outline: (novelId: string) => `outline:${novelId}`,
  events: (chapterId: string) => `events:${chapterId}`,
  assets: (projectId: string) => `assets:${projectId}`,
  skeleton: (projectId: string) => `skeleton:${projectId}`,
  strategy: (projectId: string) => `strategy:${projectId}`,
  episodeScript: (ref: string) => `episode_script:${ref}`,
  shootingPlan: (ref: string) => `shooting_plan:${ref}`,
  storyboard: (ref: string) => `storyboard:${ref}`,
} as const;
