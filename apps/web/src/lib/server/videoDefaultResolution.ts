/**
 * 视频未显式选档时的默认档位（D-317）：由项目画质映射到所选模型 profile 的档位。
 *
 * 为什么存在：此前取 `profile.constraints.resolutions[0]`，本地 H3 的首档是 480P 快速预览档，
 * 720p 项目的成片因此全部落在 480×864。口径与创建页的档位别名一致（720P 兼容 768P、1080P 兼容 2K，
 * 见 2026-10-07-video-resolution-fixed.md D-2）；客户端模块服务端不直接导入，所以别名表在这里独立一份。
 */
import { type ResolutionTier, normalizeResolution } from "@markartland/shared/projectOptions";

/** 各画质档对应的 profile 档位写法（小写比较）。 */
const TIER_ALIASES: Record<ResolutionTier, readonly string[]> = {
  "480p": ["480p", "512p"],
  "720p": ["720p", "768p"],
  "1080p": ["1080p", "2k"],
};

/**
 * 在 profile 档位里挑项目画质对应的一档；找不到对应档位退回列表首项（不凭空造档位），列表为空返回 null。
 * `projectQuality` 为空按默认 720p。
 */
export function defaultVideoResolution(
  projectQuality: string | null | undefined,
  available: readonly string[],
): string | null {
  const aliases = TIER_ALIASES[normalizeResolution(projectQuality)];
  const matched = available.find((tier) => aliases.includes(tier.toLowerCase()));
  return matched ?? available[0] ?? null;
}
