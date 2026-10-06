"use client";

/**
 * 个人连接的模型列表管理：读写连接定义里「声明」的模型，而不是端点的发现结果。
 *
 * 数据来源：`["model-defaults"]` 查询与 `PUT /api/me/providers/{id}`；任何写成功后同时失效
 * `["connections-classified", "user"]`、`["me-catalog"]`、`["connections"]`，让卡片列表与模型选择器一起刷新。
 * 默认绑定悬空防护：改名/删除动到当前默认指向的那个模型名时，同一次保存流程里追加
 * `DELETE /api/me/model-defaults?kind=...` 清掉绑定（服务端不跟随改名）；若这一步失败，先失效
 * `["model-defaults"]` 与连接列表查询让界面反映已保存的定义，再显式报可重试的错误——
 * 定义已保存、只差清绑定这一步，不能按整体失败呈现。
 * 状态集合：空列表（未声明模型）、编辑态（每行原地切表单）、每行的链接测试（无 / 运行中 / 判定文案）。
 * 响应式：表单用 `flex-wrap`，窄屏时字段与按钮换行；没有触控专有分支。
 *
 * 凭证分层与并发（D-020、D-024）：同一 provider 先取个人连接、没有再落到系统连接；每条连接（配置行）
 * 自带并发与限流池，池键是 `${providerId}::${configId}`，所以同一个 provider 的两条连接互不挤占。
 * 本组件只写连接自己的定义与 `enabledModels` 白名单，不碰凭证值。
 *
 * 边界：本组件不判断连接是否可用——那是外层卡片的「测试连接」；这里的链接测试只回答
 * 「端点自己的列表里有没有这个模型 id」。
 */

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { type ConnectionKind, transportAllowsKind, transportsForKinds } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, PlugZap, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import {
  type ConnectionCard,
  type DeclaredConnectionModel,
  isLastEnabledModel,
  isModelDeclared,
  isModelEnabled,
  nextEnabledModels,
  personalDefinitionUpdate,
  transportLabel,
  withModelAdded,
  withModelRemoved,
} from "./apiConnectionsModel";

/**
 * 文本模型行的视觉（图像输入）能力标注，内置与个人两处模型列表共用（`ConnectionModels` 从这里引入）。
 * 来源只有定义里的 `supportsVision`：true 显示「视觉」；显式 false 不标；没声明过（自定义网关的
 * 手写模型、发现得到而定义里没有的模型）显示「未核实」——能力标注必须有契约证据，缺证据不得标成
 * 已支持（docs/dev-rules/provider-and-model-connections.md §2）。不提供用户切换开关。
 */
export function ModelVisionBadge({ support }: { support: boolean | undefined }) {
  const { t } = useI18n();
  if (support === false) return null;
  const verified = support === true;
  return (
    <span
      className={`chip shrink-0 border ${
        verified
          ? "border-accent bg-accent-soft text-accent-fg"
          : "border-line bg-surface text-fg-subtle"
      }`}
    >
      {verified ? t.connectionsModelVision : t.connectionsModelVisionUnverified}
    </span>
  );
}

/** `GET /api/me/model-defaults` 的返回：按类别给出当前用户的默认绑定。 */
interface Defaults {
  defaults: Partial<
    Record<ConnectionKind, { providerId: string; modelName: string; scope: string }>
  >;
}

/** 一行链接测试的结果：进行中，或一个带文案的判定（`ok` 只反映这次探测）。 */
type ModelTestState = { state: "running" } | { state: "verdict"; ok: boolean | null; text: string };

/** 编辑态的草稿；对应哪一行由 `editingId` 记着。 */
interface ModelEditDraft {
  /** 发给端点的模型 id；改它等于换模型，重名要在本地先拦。 */
  modelName: string;
  /** 显示名；留空时保存回落成 id。 */
  name: string;
  /** 本行协议覆盖，仅当连接级协议不支持本类别时才随提交发出。 */
  transport: string;
}

/**
 * 个人连接的模型管理：管理的是「这个连接声明了什么模型」，不是远端列表的镜像。
 *
 * 自定义端点没有理由提供发现接口；即便它恰好会应答 `/models`（Volcengine Ark 就会），那个结果也不是契约——
 * 这条连接能生成什么，完全由它自己的定义声明。所以本面板直接读写声明，不依赖发现。
 *
 * 每行只显示模型 id，带四个纯图标动作：链接测试、编辑、移除与启停开关。开关写的是连接的
 * `enabledModels` 白名单（空 = 全部启用，与 `ProviderRegistry.enabledModels` 同语义）；每行的
 * 链接测试会强制重新拉一次端点自己的列表，报告这个 id 是否真的在里面。连接是否可用由外层卡片的
 * 「测试连接」判断，本面板从不声称连接是通的。
 */
export function PersonalConnectionModels({
  card,
  kind,
}: {
  card: ConnectionCard;
  /** 卡片上方的类别页签：新模型加入的类别。 */
  kind: ConnectionKind;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;
  const [adding, setAdding] = useState(false);
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ModelEditDraft | null>(null);
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});
  const [error, setError] = useState<string | null>(null);

  // 只有当连接级协议真的能服务这个类别时，模型才可以继承它。多模态连接靠逐模型协议覆盖把别的类别
  // 接出去，所以表单必须给出这个覆盖项——否则纯文本协议会把其它页签全变成死路。
  const inherits = transportAllowsKind(card.transport as never, kind);
  const protocols = transportsForKinds([kind]);
  const [transport, setTransport] = useState(() => protocols[0] ?? "");

  const models = card.declaredModels.filter((model) => model.kind === kind);
  const declaredNames = card.declaredModels.map((model) => model.modelName);

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
  });
  const currentDefault = defaults.data?.defaults?.[kind];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
    queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
    queryClient.invalidateQueries({ queryKey: ["connections"] });
  };

  const save = useMutation({
    mutationFn: async (input: {
      models: readonly DeclaredConnectionModel[];
      enabledModels?: string[];
      /** 改名/删除动到了当前默认指向的模型名时置真：保存成功后清掉这条悬空默认绑定。 */
      clearStaleDefault?: boolean;
    }) => {
      const body = personalDefinitionUpdate(card, input.models);
      // 造不出 body 的卡片不是可编辑的个人行（内置连接走另一套组件）；直接抛错好过发一个必然被拒的定义。
      if (!body) throw new Error("invalid_input");
      await api(`/api/me/providers/${card.id}`, {
        method: "PUT",
        json: input.enabledModels ? { ...body, enabledModels: input.enabledModels } : body,
      });
      if (!input.clearStaleDefault) return null;
      // 定义保存成功但默认绑定还指向旧名字——服务端不跟随改名，留着就是悬空引用，这里在同一次
      // 保存流程里清掉它，让该类回到全局解析链。
      // 走原生 fetch 而不是 `api()`：该端点成功返回 204 无 body，`api()` 无条件 `res.json()` 会把
      // 成功误判成解析错误抛出。
      const response = await fetch(`/api/me/model-defaults?kind=${kind}`, { method: "DELETE" });
      if (!response.ok) {
        // PUT 已成功，只差清绑定这一步：先失效查询让界面反映已保存的定义（悬空的「默认」标记
        // 随刷新消失），再按可重试的专用错误呈现——不能按整体保存失败呈现，也不能静默吞掉。
        queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
        invalidate();
        throw new Error("default_clear_failed");
      }
      return null;
    },
    onSuccess: () => {
      setAdding(false);
      setModelName("");
      setDisplayName("");
      setEditingId(null);
      setEditDraft(null);
      setError(null);
      // 默认绑定可能被本次保存清掉（改名/删除当前默认），一并失效让「默认」标记同步消失。
      queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
      invalidate();
    },
    onError: (mutationError) => setError(saveErrorText(mutationError)),
  });

  // 开关只写配置里的白名单，不写定义：不需要 revision，过期的设置页也能把模型关掉。
  const toggleEnabled = useMutation({
    mutationFn: (enabledModels: string[]) =>
      api(`/api/me/providers/${card.id}`, { method: "PUT", json: { enabledModels } }),
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (mutationError) => setError(saveErrorText(mutationError)),
  });

  // 链接测试回答的是「端点列不列这个模型」——对保存版本发只读远端探针，只查这一个 id。
  // 发现是辅助手段（失败从不挡生成），所以判定只说探测到了什么，不承诺更多。
  const testModel = useMutation({
    mutationFn: async (id: string) => {
      setTests((current) => ({ ...current, [id]: { state: "running" } }));
      try {
        const result = await api<{
          probe: { ok: boolean | null; code?: string | null; detail?: string };
        }>(`/api/me/providers/${card.id}/models?kind=${kind}&verify=${encodeURIComponent(id)}`);
        const found = result.probe.ok;
        setTests((current) => ({
          ...current,
          [id]: {
            state: "verdict",
            ok: found,
            text:
              found === null
                ? t.connectionsModelTestUnknown
                : found
                  ? t.connectionsModelTestOk
                  : result.probe.code === "model_probe_not_found"
                    ? t.connectionsModelTestMissing
                    : `${t.connectionsModelTestFailed} · ${result.probe.detail ?? ""}`,
          },
        }));
      } catch (mutationError) {
        const message =
          mutationError instanceof Error ? mutationError.message : String(mutationError);
        setTests((current) => ({
          ...current,
          [id]: {
            state: "verdict",
            ok: false,
            text: `${t.connectionsModelTestFailed} · ${message}`,
          },
        }));
      }
    },
  });

  const setDefault = useMutation({
    mutationFn: (input: { providerId: string; modelName: string }) =>
      api("/api/me/model-defaults", {
        method: "PUT",
        json: { kind, scope: "user", ...input },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
      invalidate();
    },
  });

  /** 稳定错误码转成告诉用户怎么办的一句话。 */
  const saveErrorText = (mutationError: unknown): string => {
    const message = mutationError instanceof Error ? mutationError.message : String(mutationError);
    if (message.includes("revision_conflict")) return t.connectionsRevisionConflict;
    if (message.includes("provider_in_use")) return t.connectionsDuplicateModel;
    // 定义已保存、只差清掉悬空默认绑定这一步：告诉用户保存成功但绑定清理失败，可重试或改选默认。
    if (message.includes("default_clear_failed")) return t.connectionsModelDefaultClearFailed;
    // 定义校验器不允许改完以后某个已声明类别没有任何可达模型或协议
    // （`validatePersonalProviderDefinition` 的「每个声明类别必须可达」）——实际几乎总是
    // 「你在删这一类的最后一个模型」。
    if (message.includes("unsupported_transport_kind")) return t.connectionsModelLastForKind;
    return t.connectionsModelAddFailed;
  };

  /** 新增一行声明：重名先在本地拦（服务端也会拒 `provider_in_use`）；协议可继承时不提交 `transport`。 */
  const addModel = () => {
    const id = modelName.trim();
    if (!id) return;
    if (isModelDeclared(card.declaredModels, kind, id)) {
      setError(t.connectionsModelAlreadyAdded);
      return;
    }
    setError(null);
    save.mutate({
      models: withModelAdded(card.declaredModels, {
        kind,
        modelName: id,
        name: displayName,
        ...(inherits ? {} : { transport }),
      }),
    });
  };

  /** 进入编辑态：显示名与 id 相同时留空（占位即 id），协议默认取本类别可用协议的第一项。 */
  const startEdit = (model: DeclaredConnectionModel) => {
    setError(null);
    setAdding(false);
    setEditingId(model.modelName);
    setEditDraft({
      modelName: model.modelName,
      name: model.name === model.modelName ? "" : model.name,
      transport: model.transport ?? protocols[0] ?? card.transport,
    });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft(null);
    setError(null);
  };

  /**
   * 保存一侧的编辑：只改显示名时 id 不变；改了 id 就必须避开同类目的重名。
   *
   * 白名单里只有裸模型名，所以被启用的行改名时要同步把白名单里的旧名换成新名——同一次 PUT 完成，
   * 否则改名后白名单会指向一个不存在的名字（等于把该模型静默关掉）。
   */
  const saveEdit = (original: DeclaredConnectionModel) => {
    if (!editDraft) return;
    const id = editDraft.modelName.trim();
    // 只改显示名时保留原 id；改 id 时不得与同类目的其它模型撞名。
    if (!id) return;
    if (id !== original.modelName && isModelDeclared(card.declaredModels, kind, id)) {
      setError(t.connectionsModelAlreadyAdded);
      return;
    }
    setError(null);
    const next = card.declaredModels.map((model) =>
      model.kind === kind && model.modelName === original.modelName
        ? {
            ...model,
            modelName: id,
            name: editDraft.name.trim() || id,
            ...(inherits ? {} : { transport: editDraft.transport }),
          }
        : model,
    );
    // 白名单里的行改名后仍保持启用——白名单是一串裸名，同一次 PUT 把条目一起改名即可。
    const enabledModels =
      id !== original.modelName &&
      card.enabledModels.length > 0 &&
      card.enabledModels.includes(original.modelName)
        ? card.enabledModels.map((name) => (name === original.modelName ? id : name))
        : undefined;
    // 被改名的是当前默认指向的模型时，这次 PUT 一成功绑定就悬空——同一次保存流程里追加清默认。
    const clearsDefault =
      id !== original.modelName &&
      currentDefault?.providerId === card.id &&
      currentDefault?.modelName === original.modelName;
    save.mutate({ models: next, enabledModels, clearStaleDefault: clearsDefault });
  };

  /**
   * 移除一行声明；删掉某类最后一个可达模型会被服务端定义校验拒掉（`unsupported_transport_kind`），这里不预判。
   * 被删的是当前默认指向的模型时，同一次保存流程里清掉随之悬空的默认绑定。
   */
  const removeModel = (id: string) => {
    setError(null);
    save.mutate({
      models: withModelRemoved(card.declaredModels, kind, id),
      clearStaleDefault: currentDefault?.providerId === card.id && currentDefault?.modelName === id,
    });
  };

  return (
    <div className="connection-personal-models space-y-3">
      {/* 模型列表标题，新增动作放右侧——列表是这段的主体，新增是它唯一明显的手势。 */}
      <div className="flex items-center justify-between">
        <h4 className="text-14 font-medium text-fg">{t.connectionsModelsTitle}</h4>
        <button
          type="button"
          className="btn-ghost btn-sm"
          aria-expanded={adding}
          onClick={() => {
            setError(null);
            cancelEdit();
            setAdding((value) => !value);
          }}
        >
          <Plus size={12} aria-hidden="true" />
          {t.connectionsAddModel}
        </button>
      </div>

      {models.length === 0 && !adding ? (
        <p className="rounded-xl border border-dashed border-line px-3 py-3 text-center text-12 text-fg-subtle">
          {t.connectionsModelsEmpty}
        </p>
      ) : (
        models.length > 0 && (
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {models.map((model) => {
              if (editingId === model.modelName && editDraft) {
                const draft = editDraft;
                const id = draft.modelName.trim();
                const duplicate =
                  id !== model.modelName && isModelDeclared(card.declaredModels, kind, id);
                const isDefault =
                  currentDefault?.providerId === card.id &&
                  currentDefault?.modelName === model.modelName;
                return (
                  <li key={model.modelName} className="space-y-2 bg-surface/40 px-2.5 py-2">
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="min-w-36 flex-1 space-y-1">
                        <span className="text-12 text-fg-muted">{t.connectionsManualModel}</span>
                        <input
                          className="input w-full font-mono text-12"
                          value={draft.modelName}
                          onChange={(event) =>
                            setEditDraft({ ...draft, modelName: event.target.value })
                          }
                        />
                      </label>
                      <label className="min-w-36 flex-1 space-y-1">
                        <span className="text-12 text-fg-muted">
                          {t.connectionsManualModelName}
                        </span>
                        <input
                          className="input w-full"
                          value={draft.name}
                          onChange={(event) => setEditDraft({ ...draft, name: event.target.value })}
                        />
                      </label>
                      {!inherits && (
                        <label className="space-y-1">
                          <span className="text-12 text-fg-muted">{t.connectionsProtocol}</span>
                          <select
                            className="input"
                            value={draft.transport}
                            onChange={(event) =>
                              setEditDraft({ ...draft, transport: event.target.value })
                            }
                          >
                            {protocols.map((protocol) => (
                              <option key={protocol} value={protocol}>
                                {transportLabel(protocol, label)}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <span className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm px-2.5"
                          disabled={save.isPending || id.length === 0 || duplicate}
                          onClick={() => saveEdit(model)}
                        >
                          <Check size={12} aria-hidden="true" />
                          {t.connectionsModelSave}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-2"
                          onClick={cancelEdit}
                        >
                          <X size={12} aria-hidden="true" />
                          {t.connectionsCancel}
                        </button>
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-12">
                      {duplicate && (
                        <span className="text-status-danger-fg">
                          {t.connectionsModelAlreadyAdded}
                        </span>
                      )}
                      {isDefault ? (
                        <span className="chip border border-accent bg-accent-soft text-accent-fg">
                          {commerceText(locale, "isDefault")}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost btn-xs"
                          disabled={setDefault.isPending}
                          onClick={() =>
                            setDefault.mutate({
                              providerId: card.id,
                              modelName: draft.modelName.trim() || model.modelName,
                            })
                          }
                        >
                          {commerceText(locale, "setDefault")}
                        </button>
                      )}
                    </div>
                  </li>
                );
              }

              const enabled = isModelEnabled(card.enabledModels, model.modelName);
              const lastEnabled = isLastEnabledModel(
                card.enabledModels,
                declaredNames,
                model.modelName,
              );
              const test = tests[model.modelName];
              return (
                <li key={model.modelName} className="connection-personal-row bg-panel px-4 py-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-3">
                    {/* 行上只显示声明的模型 id——正是端点期望的那个字符串，不加任何后缀。 */}
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="break-words text-13 font-medium text-fg">
                        {model.modelName}
                      </span>
                      {kind === "text" && (
                        <ModelVisionBadge support={card.visionByModel[model.modelName]} />
                      )}
                    </span>
                    <span className="connection-model-tools flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0"
                        title={t.connectionsModelLinkTest}
                        aria-label={`${t.connectionsModelLinkTest} ${model.modelName}`}
                        disabled={testModel.isPending}
                        onClick={() => testModel.mutate(model.modelName)}
                      >
                        <PlugZap
                          size={13}
                          aria-hidden="true"
                          className={test?.state === "running" ? "animate-pulse" : ""}
                        />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0"
                        title={t.connectionsModelEdit}
                        aria-label={`${t.connectionsModelEdit} ${model.modelName}`}
                        disabled={save.isPending}
                        onClick={() => startEdit(model)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-xs w-7 p-0 text-fg-subtle"
                        aria-label={`${t.connectionsModelRemove} ${model.modelName}`}
                        disabled={save.isPending}
                        onClick={() => removeModel(model.modelName)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={`${
                          enabled ? t.connectionsModelDisable : t.connectionsModelEnable
                        } ${model.modelName}`}
                        title={
                          enabled && lastEnabled
                            ? t.connectionsModelLastEnabled
                            : enabled
                              ? t.connectionsModelDisable
                              : t.connectionsModelEnable
                        }
                        disabled={toggleEnabled.isPending || (enabled && lastEnabled)}
                        onClick={() => {
                          const next = nextEnabledModels(
                            card.enabledModels,
                            declaredNames,
                            model.modelName,
                            !enabled,
                          );
                          if (next) toggleEnabled.mutate(next);
                        }}
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full px-0.5 transition-colors disabled:opacity-50 ${
                          enabled ? "bg-accent" : "bg-line-strong"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-block h-3 w-3 rounded-full bg-control-fg transition-transform ${
                            enabled ? "translate-x-3" : "translate-x-0"
                          }`}
                        />
                      </button>
                    </span>
                  </div>
                  {test?.state === "verdict" && (
                    <p
                      className={`mt-1 text-11 ${
                        test.ok === null
                          ? "text-fg-muted"
                          : test.ok
                            ? "text-status-success-fg"
                            : "text-status-danger-fg"
                      }`}
                    >
                      {test.text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )
      )}

      {/* 新增表单由标题右侧的按钮展开：两个字段加动作排在一行，新增模型是一步完成的动作。 */}
      {adding && (
        <div className="rounded-xl border border-line bg-panel p-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-36 flex-1 space-y-1">
              <span className="text-12 text-fg-muted">{t.connectionsManualModel}</span>
              <input
                className="input w-full font-mono text-12"
                value={modelName}
                onChange={(event) => setModelName(event.target.value)}
              />
            </label>
            <label className="min-w-36 flex-1 space-y-1">
              <span className="text-12 text-fg-muted">{t.connectionsManualModelName}</span>
              <input
                className="input w-full"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>
            {!inherits && (
              <label className="space-y-1">
                <span className="text-12 text-fg-muted">{t.connectionsProtocol}</span>
                <select
                  className="input"
                  value={transport}
                  onChange={(event) => setTransport(event.target.value)}
                >
                  {protocols.map((protocol) => (
                    <option key={protocol} value={protocol}>
                      {transportLabel(protocol, label)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-sm shrink-0 px-2.5"
              disabled={save.isPending || modelName.trim().length === 0}
              onClick={addModel}
            >
              <Plus size={12} aria-hidden="true" />
              {t.connectionsModelConfirmAdd}
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm shrink-0 px-2"
              onClick={() => {
                setAdding(false);
                setModelName("");
                setDisplayName("");
                setError(null);
              }}
            >
              {t.connectionsCancel}
            </button>
          </div>
          <p className="mt-2 text-12 text-fg-subtle">{t.connectionsAddModelHint}</p>
        </div>
      )}

      {error && <p className="text-12 text-status-danger-fg">{error}</p>}
    </div>
  );
}
