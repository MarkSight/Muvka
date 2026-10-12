"use client";

/**
 * 角色设定板人工确认门（U2）：确认当前设定板图、撤销确认，以及设定板换图后的「需重新确认」提示。
 *
 * 数据通道：资产行的 `generatedImagePath / referenceImagePath / sheetConfirmedImagePath` → 共享判定
 * （`characterSheetLocation` / `isCharacterSheetUnconfirmed`，与服务端同一口径）→ 本组件；
 * 写操作走 `POST / DELETE assets/:id/sheet-confirmation`，成功后失效资产查询。
 * 状态（互斥）：没有设定图——不渲染；已确认（确认记录等于当前图）；需重新确认（曾经确认过、之后图变了）；
 * 未确认。未确认的角色不能被分镜引用，所以未确认 / 需重新确认时都说明这个后果。
 * 失败：以白话显示，不露原码。
 */
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { useI18n } from "@/lib/i18n/provider";
import { characterSheetLocation, isCharacterSheetUnconfirmed } from "@markartland/shared";
import { useQueryClient } from "@tanstack/react-query";
import { CHIP_TONE_CLASSES } from "../chipTone";

export interface CharacterSheetAsset {
  id: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  sheetConfirmedImagePath: string | null;
}

export function CharacterSheetConfirmation({
  projectId,
  asset,
}: {
  projectId: string;
  asset: CharacterSheetAsset;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const action = useServerAction();
  if (characterSheetLocation(asset) === null) return null;

  const unconfirmed = isCharacterSheetUnconfirmed({ type: "character", ...asset });
  const changedSinceConfirmed = unconfirmed && asset.sheetConfirmedImagePath !== null;

  async function send(method: "POST" | "DELETE") {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/assets/${asset.id}/sheet-confirmation`, { method }),
    );
    if (done) queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {!unconfirmed ? (
          <>
            <span className={`chip ${CHIP_TONE_CLASSES.success}`}>{t.sheetConfirmedStatus}</span>
            <button
              type="button"
              className="btn-ghost btn-xs"
              disabled={action.busy}
              onClick={() => send("DELETE")}
            >
              {t.sheetRevokeAction}
            </button>
          </>
        ) : (
          <>
            <span className={`chip ${CHIP_TONE_CLASSES.warning}`}>
              {changedSinceConfirmed ? t.sheetNeedsReconfirmStatus : t.sheetUnconfirmedStatus}
            </span>
            <button
              type="button"
              className="btn btn-outline btn-xs"
              disabled={action.busy}
              onClick={() => send("POST")}
            >
              {t.sheetConfirmAction}
            </button>
          </>
        )}
      </div>
      {unconfirmed && (
        <p className="text-12 text-fg-subtle">{t.sheetUnconfirmedBlocksStoryboards}</p>
      )}
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}
    </div>
  );
}
