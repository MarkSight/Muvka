/**
 * 生成流的 key 构造器：一条流由 `projectId` + 流 key `${kind}:${id}` 标识
 * （如 `chapter:chp_1`、`bible:nov_1`、`events:chp_9`、`episode_script:ep_4`）。
 *
 * 为什么不放在 `lib/server`（注册表本身在那里）：服务端生产方（任务 worker、agent 流桥）与客户端
 * 消费方（把队列里的任务映射到它驱动的流，见 `lib/client/taskStreamKey.ts`）必须算出逐字相同的
 * key，把这几段模板在客户端再抄一份会悄悄跑偏。
 * 同构：与 `lib/server/generationStream.ts` 同一口径，新增 kind 时两边同步；键里只放裸 id，
 * 不要再拼 `projectId`。
 */
export const generationStreamKey = {
  chapter: (id: string) => `chapter:${id}`,
  bible: (novelId: string) => `bible:${novelId}`,
  outline: (novelId: string) => `outline:${novelId}`,
  events: (chapterId: string) => `events:${chapterId}`,
  assets: (projectId: string) => `assets:${projectId}`,
  skeleton: (projectId: string) => `skeleton:${projectId}`,
  strategy: (projectId: string) => `strategy:${projectId}`,
  /** `ref` 是分集剧本 id；文档流解析不出 id 时用 `"surface"` 占位。 */
  episodeScript: (ref: string) => `episode_script:${ref}`,
  /** `ref` 是分集剧本 id（分镜拍摄方案挂在分集上，不是 workspace 行）。 */
  shootingPlan: (ref: string) => `shooting_plan:${ref}`,
  /** `ref` 是分集剧本 id。 */
  storyboard: (ref: string) => `storyboard:${ref}`,
} as const;
