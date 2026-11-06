"use client";

import { useI18n } from "@/lib/i18n/provider";
import {
  type ConnectionKind,
  type PersonalEndpointOverrides,
  isCodingPlanMediaUrl,
} from "@muvka/shared";
import {
  API_FORMATS,
  API_FORMAT_PRESETS,
  type ApiFormat,
  apiFormatOf,
  applyApiFormat,
} from "./apiFormat";

/**
 * 新建与管理使用同一组端点字段；路径相对于 API Base URL，认证前缀保留尾部空格。
 *
 * 文本连接不直接摆认证头/前缀：那里放的是「API 格式」下拉（见 `apiFormat.ts`），选中即写回这两个
 * 字段，原始值收进「高级」里仍可手动覆盖——绝大多数人只需要回答「这家服务说的是哪套 API」。
 * 图片/视频/语音连接的鉴权各家不同（Vidu 的 `Token ` 前缀、ComfyUI 的路径），没有可枚举的格式，
 * 保持原来的直填字段。
 */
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
  const hasPaths = [
    "openai_image",
    "generic_tts",
    "generic_transcription",
    "generic_async_job",
    "comfyui",
  ].includes(transport);
  // 文本连接的提交路径平时不露脸（路径由接入协议决定），但它属于「API 格式」声明的端点，
  // 所以高级区里照旧给出来，让「格式与实际请求对不上」时能手工纠正。
  const isText = kind === "text";
  const fields = [
    ...(hasPaths || isText ? [{ key: "submitPath" as const, label: t.connectionsSubmitPath }] : []),
    ...(transport === "generic_async_job" || transport === "comfyui"
      ? [{ key: "pollPath" as const, label: t.connectionsPollPath }]
      : []),
    { key: "authHeader" as const, label: t.connectionsAuthHeader },
    { key: "authPrefix" as const, label: t.connectionsAuthPrefix },
  ];
  const rawFields = (
    <div className="grid gap-2 sm:grid-cols-2">
      {fields.map(({ key, label }) => (
        <label key={key} className="block space-y-1">
          <span className="text-12 text-fg-muted">{label}</span>
          <input
            className="input w-full font-mono text-12"
            autoComplete="off"
            value={endpoints[key]}
            disabled={disabled}
            onChange={(event) => onChange({ ...endpoints, [key]: event.target.value })}
          />
        </label>
      ))}
    </div>
  );
  return (
    <div className="space-y-2">
      {hasPaths && <p className="text-12 text-fg-muted">{t.connectionsEndpointHint}</p>}
      {transport === "generic_async_job" && (
        <p className="text-12 text-fg-muted">{t.connectionsAsyncHint}</p>
      )}
      {isCodingPlanMediaUrl(baseUrl, kind) && (
        <p role="alert" className="text-12 text-status-warning-fg">
          {t.connectionsCodingPlanMedia}
        </p>
      )}
      {isText ? (
        <>
          <label className="block space-y-1">
            <span className="text-12 text-fg-muted">{t.connectionsApiFormat}</span>
            <select
              className="input w-full"
              value={apiFormatOf(endpoints)}
              disabled={disabled}
              onChange={(event) =>
                onChange(applyApiFormat(event.target.value as ApiFormat, endpoints))
              }
            >
              {API_FORMATS.map((format) => (
                <option
                  key={format}
                  value={format}
                  // 没有适配器的格式只作为「这条路叫什么」列出来，选中会发不出去。
                  disabled={API_FORMAT_PRESETS[format].transport === null}
                >
                  {t[`connectionsApiFormat_${format}`]}
                </option>
              ))}
            </select>
          </label>
          <p className="text-12 text-fg-muted">{t.connectionsApiFormatHint}</p>
          <details className="space-y-2">
            <summary className="cursor-pointer text-12 text-fg-muted">
              {t.connectionsAdvanced}
            </summary>
            <div className="pt-2">{rawFields}</div>
          </details>
        </>
      ) : (
        rawFields
      )}
    </div>
  );
}
