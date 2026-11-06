"use client";

/**
 * 内置连接卡片里的模型列表与默认模型选择：拉取模型清单、标价、把某个模型设成该类的默认。
 *
 * 数据通道：`/api/me/providers/<id>/models`（本地清单，`refresh=1` 触发重新拉取）、
 * `/api/me/catalog`（价格与单位）、`/api/me/model-defaults`（四类各自的显式默认）→ 本组件；
 * 写只发 `PUT /api/me/model-defaults`。
 * 边界：本组件只管内置连接的模型发现；个人连接的模型由 `PersonalConnectionModels` 手写声明，
 * 不在这里发现。价格只读，改价在管理端。
 * 不变量：默认只写在用户层（body 里 `scope: "user"`），服务端的解析链是全局默认绑定 → 首个启用
 *   provider，凭证是个人连接 → 系统连接；不得再引入项目级层，见
 *   docs/fixlog/20260622-模型解析折叠为单一全局默认.md。
 * 渲染状态：无 loading 占位（拉取进行态由卡片上的按钮转圈表达），清单为空时显示 `unpriced`
 *   标签；目录里查不到价格行时用 `personalNoCharge` 兜底；拉取失败保留上一次成功的清单且不报错。
 * 响应式：模型独立列表行，名称可换行，默认操作在窄屏自动折行。
 */

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Box, Check } from "lucide-react";
import { useEffect, useState } from "react";
import { ModelVisionBadge } from "./PersonalConnectionModels";
import { modelDisplayName } from "./modelDisplay";

const KINDS = ["text", "image", "video", "tts", "transcription"] as const;
type Kind = (typeof KINDS)[number];

interface ModelsResponse {
  models: { modelName: string; name: string; source: string; status?: string }[];
}

/** 网关通告为不可用的模型状态；其余状态（含缺省）都当可用，不凭空猜测。 */
const UNAVAILABLE_MODEL_STATUSES = new Set(["unreachable", "unavailable"]);

function isModelUnavailable(status: string | undefined): boolean {
  return status !== undefined && UNAVAILABLE_MODEL_STATUSES.has(status.toLowerCase());
}

interface CatalogModel {
  providerId: string;
  modelName: string;
  kind: string;
  source: "remote" | "static";
  tier: string;
  creditsPerUnit: number | null;
  unit: string | null;
}

interface Defaults {
  defaults: Partial<Record<Kind, { providerId: string; modelName: string; scope: string }>>;
}

/**
 * 一条连接的模型发现 + 个人默认选择（D-004 的生命周期：保存 → 测试 → 发现 → 选默认 → 启用）。
 * 类别由卡片上方的类别页签控制，所以这里不再渲染类别 chip。拉取与价格都按类别区分，切页签不会
 * 留着上一个类别的模型。启用连接——或点 保存连接 旁边的 拉取模型 按钮——会把 `autoFetchKey`
 * 加一，向服务端要一份新清单。拉取失败按设计静默：上游可能只是暂时连不上，界面保留上一次成功的
 * 清单而不是清空。
 */
export function ConnectionModels({
  providerId,
  supportedKinds,
  kind,
  autoFetchKey = 0,
  visionByModel = {},
}: {
  providerId: string;
  supportedKinds: string[];
  /** 列出哪个类别的模型——由卡片上方的类别页签驱动。 */
  kind: Kind;
  /** 加一即可不带手动点击地重新向服务端拉取清单。 */
  autoFetchKey?: number;
  /** 文本模型的视觉能力（modelName → supportsVision，未声明为 undefined）；只在 text 类别使用。 */
  visionByModel?: Record<string, boolean | undefined>;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const kinds = KINDS.filter((supported) => supportedKinds.includes(supported));
  const [refreshNonce, setRefreshNonce] = useState(0);

  // 只有真的加过（>0）才跟着刷，避免首帧就把 refresh 标记置上。
  useEffect(() => {
    if (autoFetchKey > 0) setRefreshNonce((nonce) => nonce + 1);
  }, [autoFetchKey]);

  const models = useQuery({
    queryKey: ["connection-models", providerId, kind, refreshNonce],
    queryFn: () =>
      api<ModelsResponse>(
        `/api/me/providers/${providerId}/models?kind=${kind}${refreshNonce ? "&refresh=1" : ""}`,
      ),
    enabled: kinds.includes(kind),
    staleTime: 60_000,
  });

  // 重新拉取失败既不能报错也不能清空 chip 行：按类别缓存上一份成功清单留着
  // （按 kind 存，切类别时仍然会去拿该类别的清单）。
  const [lastGood, setLastGood] = useState<{ kind: Kind; models: ModelsResponse }>();
  useEffect(() => {
    if (models.data) setLastGood({ kind, models: models.data });
  }, [models.data, kind]);
  const visibleModels = models.data ?? (lastGood?.kind === kind ? lastGood.models : undefined);
  // 不可用模型沉到列表末尾（稳定排序，其余保持网关给的顺序），且不允许设为默认。
  const listedModels = [...(visibleModels?.models ?? [])].sort(
    (left, right) =>
      Number(isModelUnavailable(left.status)) - Number(isModelUnavailable(right.status)),
  );

  const catalog = useQuery({
    queryKey: ["me-catalog"],
    queryFn: () => api<{ models: CatalogModel[] }>("/api/me/catalog"),
    staleTime: 60_000,
  });

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
  });

  const setDefault = useMutation({
    mutationFn: (input: { providerId: string; modelName: string }) =>
      api("/api/me/model-defaults", {
        method: "PUT",
        json: { kind, scope: "user", ...input },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const currentDefault = defaults.data?.defaults[kind ?? "text"];

  return (
    <div className="space-y-2">
      {currentDefault && (
        <p className="text-12 text-fg-subtle">
          {commerceText(locale, "isDefault")}: {currentDefault.providerId} ·{" "}
          {currentDefault.modelName}
        </p>
      )}
      {/* 不设加载占位：保存连接 旁边的 拉取模型 按钮已经在转圈，这里再放一个「…」
          会被读成坏掉的行。界面上留的是上一次成功的清单（或空的 chip 行）。 */}
      <ul className="connection-model-list space-y-2">
        {listedModels.map((model) => {
          const unavailable = isModelUnavailable(model.status);
          const price = catalog.data?.models.find(
            (c) =>
              c.providerId === providerId &&
              c.modelName === model.modelName &&
              c.kind === kind &&
              c.tier === "system",
          );
          const isDefault =
            currentDefault?.providerId === providerId &&
            currentDefault?.modelName === model.modelName;
          return (
            <li
              key={model.modelName}
              className={`connection-model-row flex min-w-0 items-center gap-3 rounded-lg border p-3 ${isDefault ? "border-accent/30 bg-accent-soft" : "border-line bg-panel"}`}
            >
              <span
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface text-fg-subtle"
                aria-hidden="true"
              >
                <Box size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="break-words text-13 font-medium text-fg">
                    {modelDisplayName(model.modelName, model.name, t, kind)}
                  </span>
                  {kind === "text" && <ModelVisionBadge support={visionByModel[model.modelName]} />}
                  {unavailable && (
                    <span className="chip shrink-0 border border-status-warning-border bg-status-warning-soft text-status-warning-fg">
                      {t.connectionsModelUnavailable}
                    </span>
                  )}
                </span>
                {price?.creditsPerUnit != null ? (
                  <span className="mt-1 block text-12 text-fg-muted">
                    {price.creditsPerUnit}{" "}
                    {commerceText(locale, "creditsPerUnit").replace("{unit}", price.unit ?? kind)}
                  </span>
                ) : (
                  <span className="mt-1 block text-12 text-fg-subtle">
                    {commerceText(locale, "personalNoCharge")}
                  </span>
                )}
              </div>
              <button
                type="button"
                className={`btn-ghost btn-sm shrink-0 ${isDefault ? "text-accent-fg" : ""}`}
                disabled={setDefault.isPending || isDefault || unavailable}
                onClick={() => setDefault.mutate({ providerId, modelName: model.modelName })}
              >
                {isDefault && <Check size={14} aria-hidden="true" />}
                {isDefault ? commerceText(locale, "isDefault") : commerceText(locale, "setDefault")}
              </button>
            </li>
          );
        })}
        {listedModels.length === 0 && !models.isError && (
          <li className="rounded-lg border border-dashed border-line py-5 text-center text-13 text-fg-subtle">
            {commerceText(locale, "unpriced")}
          </li>
        )}
      </ul>
    </div>
  );
}
