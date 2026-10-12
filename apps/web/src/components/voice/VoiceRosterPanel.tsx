"use client";

/**
 * 制作页「角色音色」清单（D-410）：顶部旁白音色，下面每个角色一张音色卡。
 *
 * 数据通道：`/api/projects/:id/assets`（与资产页共用查询键 `["assets", projectId, "all"]`，只取角色）→
 * 每个角色渲染 `CharacterVoiceCard`；旁白用 `NarratorVoiceSetting`。音色库与任务查询由子组件各自订阅，
 * react-query 去重，所以这里只多一次资产请求。
 * 状态：加载中给 `loading`；没有角色给空状态并指向资产页。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { CharacterVoiceCard } from "./CharacterVoiceCard";
import { NarratorVoiceSetting } from "./NarratorVoiceSetting";

interface RosterAsset {
  id: string;
  type: string;
  name: string;
}

export function VoiceRosterPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const assets = useQuery({
    queryKey: ["assets", projectId, "all"],
    queryFn: () => api<{ assets: RosterAsset[] }>(`/api/projects/${projectId}/assets`),
  });
  const characters = (assets.data?.assets ?? []).filter((asset) => asset.type === "character");

  return (
    <section className="panel result-surface space-y-3 p-4">
      <h3 className="text-14 font-medium text-fg-heading">{t.voiceRosterTitle}</h3>
      <NarratorVoiceSetting projectId={projectId} />
      {assets.isLoading ? (
        <p className="text-13 text-fg-subtle">{t.loading}</p>
      ) : characters.length === 0 ? (
        <p className="text-13 text-fg-subtle">{t.voiceRosterEmpty}</p>
      ) : (
        <ul className="space-y-3">
          {characters.map((character) => (
            <li key={character.id} className="space-y-1">
              <h4 className="text-13 font-medium text-fg">{character.name}</h4>
              <CharacterVoiceCard projectId={projectId} asset={character} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
