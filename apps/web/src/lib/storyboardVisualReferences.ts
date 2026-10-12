/**
 * 分镜「必需视觉参考」的选择规则（纯函数，服务端解析与客户端分镜表共用）。
 *
 * 为什么存在：图片档位最多只接 2 张参考图，分镜挂接的资产常多于 2 个。用户裁决：必需视觉参考限 2 个
 * （场景 + 本镜主角色），其余挂接资产为「提及」，只以文字进入提示词。D-313：同框 ≥2 个角色时参考改为
 * 两张角色板、场景改由文字描述，否则第二个角色没有参考，模型会串脸或克隆第一个角色。库里旧数据的 `ord` 不保证场景在前，
 * 所以读取时按类型优先级选，而不是直接取 ord 前 2 位。
 */

/** 必需视觉参考的数量上限；与 `MAX_STORYBOARD_IMAGE_REFERENCES` 同值，由路由模块的测试守住一致。 */
export const MAX_STORYBOARD_VISUAL_REFERENCES = 2;

/** 一条挂接：`type` 为 null 表示类型无法确定。 */
export interface StoryboardVisualReferenceCandidate {
  assetId: string;
  type: string | null;
  ord: number;
}

/**
 * 选出必需视觉参考与提及。
 *
 * 规则：按 ord 排序后，≥2 个角色取前两个角色；否则先取第一个场景、再取第一个角色，不足 2 个时依次补道具、其余场景。
 * 任一挂接类型无法确定（`type === null`）时无法按类型裁决，退回 ord 前 2 位。
 * `required` 按「场景、角色、…」的选取顺序返回，`mentions` 保持 ord 原序。
 */
export function selectRequiredVisualReferences<T extends StoryboardVisualReferenceCandidate>(
  items: readonly T[],
): { required: T[]; mentions: T[] } {
  const sorted = [...items].sort((left, right) => left.ord - right.ord);
  let required: T[];
  if (sorted.some((item) => item.type === null)) {
    required = sorted.slice(0, MAX_STORYBOARD_VISUAL_REFERENCES);
  } else {
    const ofType = (type: string) => sorted.filter((item) => item.type === type);
    const scenes = ofType("scene");
    const characters = ofType("character");
    const props = ofType("prop");
    required =
      characters.length >= 2
        ? characters.slice(0, MAX_STORYBOARD_VISUAL_REFERENCES)
        : [...scenes.slice(0, 1), ...characters, ...props, ...scenes.slice(1)].slice(
            0,
            MAX_STORYBOARD_VISUAL_REFERENCES,
          );
  }
  const picked = new Set(required);
  return { required, mentions: sorted.filter((item) => !picked.has(item)) };
}

/**
 * 写入顺序：场景在前，其次角色，其余保持原序（只排序不删除）。
 * 这样界面按 ord 展示的前 2 位与读取时的选择结果一致。
 */
export function orderForStoryboardWrite<T extends { type: string | null }>(
  items: readonly T[],
): T[] {
  const rank = (item: T) => (item.type === "scene" ? 0 : item.type === "character" ? 1 : 2);
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => rank(left.item) - rank(right.item) || left.index - right.index)
    .map(({ item }) => item);
}
