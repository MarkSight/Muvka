"use client";

import { useI18n } from "@/lib/i18n/provider";
import {
  type ConnectionKind,
  type PersonalEndpointOverrides,
  isCodingPlanMediaUrl,
} from "@markartland/shared";

/** 新建与管理使用同一组端点字段；路径相对于 API Base URL，认证前缀保留尾部空格。 */
export function ConnectionEndpointFields({
  transport,
  endpoints,
  onChange,
  baseUrl,
  kind,
  disabled = false,
}: {
  transport: string;
  endpoints: PersonalEndpointOverrides;
  onChange: (endpoints: PersonalEndpointOverrides) => void;
  baseUrl: string;
  kind: ConnectionKind;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const hasPaths = ["openai_image", "generic_tts", "generic_async_job", "comfyui"].includes(
    transport,
  );
  const fields = [
    ...(hasPaths ? [{ key: "submitPath" as const, label: t.connectionsSubmitPath }] : []),
    ...(transport === "generic_async_job" || transport === "comfyui"
      ? [{ key: "pollPath" as const, label: t.connectionsPollPath }]
      : []),
    { key: "authHeader" as const, label: t.connectionsAuthHeader },
    { key: "authPrefix" as const, label: t.connectionsAuthPrefix },
  ];
  return (
    <div className="space-y-2">
      {hasPaths && <p className="text-xs text-zinc-400">{t.connectionsEndpointHint}</p>}
      {transport === "generic_async_job" && (
        <p className="text-xs text-zinc-400">{t.connectionsAsyncHint}</p>
      )}
      {isCodingPlanMediaUrl(baseUrl, kind) && (
        <p role="alert" className="text-xs text-status-warning-fg">
          {t.connectionsCodingPlanMedia}
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {fields.map(({ key, label }) => (
          <label key={key} className="block space-y-1">
            <span className="text-xs text-zinc-400">{label}</span>
            <input
              className="input w-full font-mono text-xs"
              autoComplete="off"
              value={endpoints[key]}
              disabled={disabled}
              onChange={(event) => onChange({ ...endpoints, [key]: event.target.value })}
            />
          </label>
        ))}
      </div>
    </div>
  );
}
