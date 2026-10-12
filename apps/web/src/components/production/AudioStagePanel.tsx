"use client";

/**
 * 制作页「音频」页签（D-410 / D-422）：旁白与角色音色清单、本集场景环境声与配乐的选择，以及音效库入口。
 *
 * 数据通道：分镜表查询（与分镜表页签共用键 `["episode-storyboard-table", projectId, episodeId]`，
 * 只取各镜 `videoDesc.scene` 得到本集场景列表）→ `SoundChoicesPanel`；音色清单由 `VoiceRosterPanel` 自取。
 * 边界：本组件不发写请求，写操作都在子面板里；音效库页是独立路由（`/p/:id/sound-library`），这里只放链接。
 */
import { SoundChoicesPanel } from "@/components/sound/SoundChoicesPanel";
import { VoiceRosterPanel } from "@/components/voice/VoiceRosterPanel";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

export function AudioStagePanel({
  projectId,
  episodeId,
}: {
  projectId: string;
  episodeId: string;
}) {
  const { t } = useI18n();
  const storyboards = useQuery({
    queryKey: ["episode-storyboard-table", projectId, episodeId],
    queryFn: () =>
      api<{ storyboards: { videoDesc?: { scene?: string } }[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`,
      ),
  });
  const scenes = (storyboards.data?.storyboards ?? []).flatMap((row) =>
    row.videoDesc?.scene ? [row.videoDesc.scene] : [],
  );

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Link href={`/p/${projectId}/sound-library`} className="btn btn-outline btn-xs">
          {t.soundLibraryLink}
        </Link>
      </div>
      <VoiceRosterPanel projectId={projectId} />
      <SoundChoicesPanel projectId={projectId} episodeId={episodeId} scenes={scenes} />
    </div>
  );
}
