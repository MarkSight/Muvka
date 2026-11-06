"use client";

/**
 * 个人连接的模型列表管理：读写连接定义里「声明」的模型，而不是端点的发现结果。
 *
 * 数据来源：`["model-defaults"]` 查询与 `PUT /api/me/providers/{id}`；任何写成功后同时失效
 * `["connections-classified", "user"]`、`["me-catalog"]`、`["creationModelCatalog"]`、`["connections"]`，让卡片列表与模型选择器一起刷新。
 * 默认绑定悬空防护：改名/删除动到当前默认指向的那个模型名时，同一次保存流程里追加
 * `DELETE /api/me/model-defaults?kind=...` 清掉绑定（服务端不跟随改名）；若这一步失败，先失效
 * `["model-defaults"]` 与连接列表查询让界面反映已保存的定义，再显式报可重试的错误——
 * 定义已保存、只差清绑定这一步，不能按整体失败呈现。
 * 状态集合：空列表（未声明模型）、编辑态（每行原地切表单）、每行的连接测试（无 / 运行中）；
 * 测试结论不写在这里，由连接卡在右下角提示。
 * 响应式：表单用 `flex-wrap`，窄屏时字段与按钮换行；没有触控专有分支。
 *
 * 凭证分层与并发（D-020、D-024）：同一 provider 先取个人连接、没有再落到系统连接；每条连接（配置行）
 * 自带并发与限流池，池键是 `${providerId}::${configId}`，所以同一个 provider 的两条连接互不挤占。
 * 本组件只写连接自己的定义与 `enabledModels` 白名单，不碰凭证值。
 *
 * 文本模型的长度（上下文 / 输出）：输入模型 id 后防抖查一次 `?metadata=`，把端点通报的值（或按模型名
 * 推断的值）回填到两个输入框，用户可改。回填只写「用户没动过」的框：用户手改过一次就不再覆盖，
 * 否则一边填一边被后台结果冲掉。来源（端点 / 推断）必须标出来——推断值来自一张会过期的家族表，
 * 让用户以为它是端点给的事实会直接把错误的能力写进定义。
 *
 * 边界：模型行的测试按钮跑的是整条连接的连通性测试（`POST /api/me/providers/:id/test`），不承诺
 * 单个模型可用；进行态与「表单有未保存改动」的拦截由外层卡片传入，结论也由卡片在右下角提示
 * （见 docs/designs/2026-10-07-模型行整体连接测试.md）。长度查询也从不挡保存：查不到就留空，
 * 由定义默认值兜底。
 */

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { CONNECTION_MODEL_TOKEN_MAX, type ConnectionKind, transportsForKinds } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, PlugZap, Plus, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  ProviderTrialButton,
  ProviderTrialDialog,
  ProviderTrialHistory,
} from "./ProviderTrialPanel";
import {
  type ConnectionCard,
  type DeclaredConnectionModel,
  isLastEnabledModel,
  isModelDeclared,
  isModelEnabled,
  modelTokenSummary,
  nextEnabledModels,
  personalDefinitionUpdate,
  transportLabel,
  transportStringAllowsKind,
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

/**
 * `GET …/models?metadata=` 的返回：模型长度元数据。`null` 表示该维度没有可靠值（界面留空），
 * `source` 决定界面怎么标来源。
 */
interface ModelMetadataResponse {
  metadata: {
    contextWindow: number | null;
    maxOutputTokens: number | null;
    source: "remote" | "catalog" | "unknown";
  };
}

/** 编辑态的草稿；对应哪一行由 `editingId` 记着。 */
interface ModelEditDraft {
  /** 发给端点的模型 id；改它等于换模型，重名要在本地先拦。 */
  modelName: string;
  /** 显示名；留空时保存回落成 id。 */
  name: string;
  /** 本行协议覆盖，仅当连接级协议不支持本类别时才随提交发出。 */
  transport: string;
  /** 长度输入框的原文；空串表示未声明。 */
  contextWindow: string;
  maxOutputTokens: string;
}

/**
 * 输入模型 id 之后等多久再查长度：太短会在用户还在敲字时发一串无用请求，太长会让回填看起来没反应。
 * 400ms 大致等于一次连续输入的停顿。
 */
const METADATA_DEBOUNCE_MS = 400;

/** 把长度输入框的文本转成正整数；空串或非法值返回 undefined，表示「未声明」并落回定义默认值。 */
function parseTokenInput(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** 把数字回填进输入框；`null`（没拿到）回填空串，让用户自己填。 */
function tokenInputValue(value: number | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * 长度输入框是否填了一个超出值域的值。空串不算错——空串表示「未声明」，落回定义默认值。
 *
 * 单独判一次是为了给出可读的拒绝理由：`ManualConnectionModelSchema` 会拒掉超范围的值，但那时界面
 * 只剩一句笼统的「添加失败」，用户看不出是哪个字段的问题。
 */
function tokenInputOutOfRange(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parsed = Number(trimmed);
  return !Number.isInteger(parsed) || parsed < 1 || parsed > CONNECTION_MODEL_TOKEN_MAX;
}

/**
 * 防抖查询一个模型 id 的长度元数据。
 *
 * 添加表单与编辑表单共用它，两处因此走同一条查询路径、同一份来源标注，不会各自演化出不同解释。
 * `enabled` 由调用方决定：添加表单要排除已声明的 id，编辑表单只在 id 真的被改过时才查——没改就
 * 以定义里已存的值和用户填的值之间没有第三方信息，重查只会用推断值覆盖用户确认过的数字。
 */
function useModelMetadata(
  cardId: string,
  kind: ConnectionKind,
  modelName: string,
  /** 这个模型会用的协议。多模态连接里文本模型靠模型级覆盖接出去，服务端需要它才知道去打哪个 `/models`。 */
  transport: string,
  enabled: boolean,
): {
  data: ModelMetadataResponse | undefined;
  isFetching: boolean;
  /** `data` 属于哪个模型 id（已防抖）。回填以它为准，而不是以数据对象的身份为准。 */
  resolvedFor: string;
} {
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(modelName.trim()), METADATA_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [modelName]);

  const query = useQuery({
    queryKey: ["connection-model-metadata", cardId, kind, transport, debounced],
    queryFn: () =>
      api<ModelMetadataResponse>(
        `/api/me/providers/${cardId}/models?kind=${kind}&transport=${encodeURIComponent(
          transport,
        )}&metadata=${encodeURIComponent(debounced)}`,
      ),
    enabled: enabled && debounced.length > 0,
    // 同一个模型 id 的长度在一次编辑里不会变；短缓存让反复开关表单不再打端点。
    staleTime: 5 * 60 * 1000,
    // 查不到不是错误（接口本身降级返回 unknown），重试只会拖慢回填。
    retry: false,
  });

  return { data: query.data, isFetching: query.isFetching, resolvedFor: debounced };
}

/** 长度回填提示的语气 → 文字色。`ok` 是端点给的事实，`warn` 是会过期的推断，`muted` 是没拿到。 */
const METADATA_TONE_CLASS = {
  ok: "text-status-success-fg",
  warn: "text-status-warning-fg",
  muted: "text-fg-muted",
} as const;

/** 长度回填的提示：按来源给文案与语气。 */
function metadataHint(
  source: "remote" | "catalog" | "unknown",
  t: ReturnType<typeof useI18n>["t"],
): { tone: keyof typeof METADATA_TONE_CLASS; text: string } {
  if (source === "remote") return { tone: "ok", text: t.connectionsMetadataFromEndpoint };
  if (source === "catalog") return { tone: "warn", text: t.connectionsMetadataFromCatalog };
  return { tone: "muted", text: t.connectionsMetadataUnavailable };
}

/**
 * 文本模型的两个长度输入框。
 *
 * 抽成组件是因为添加表单和编辑表单都要它：各写一份，标签、单位语义和禁用条件就会漂移。
 * 只有 `kind === "text"` 的调用方渲染它——图片/视频/TTS 模型没有这两个概念。
 */
function TokenLengthFields({
  contextWindow,
  maxOutputTokens,
  onContextWindowChange,
  onMaxOutputTokensChange,
  disabled,
  t,
}: {
  contextWindow: string;
  maxOutputTokens: string;
  onContextWindowChange: (value: string) => void;
  onMaxOutputTokensChange: (value: string) => void;
  disabled: boolean;
  t: ReturnType<typeof useI18n>["t"];
}) {
  return (
    <>
      <label className="w-32 space-y-1">
        <span className="text-12 text-fg-muted">{t.connectionsContextWindow}</span>
        <input
          className="input w-full"
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          disabled={disabled}
          value={contextWindow}
          onChange={(event) => onContextWindowChange(event.target.value)}
        />
      </label>
      <label className="w-32 space-y-1">
        <span className="text-12 text-fg-muted">{t.connectionsMaxOutputTokens}</span>
        <input
          className="input w-full"
          type="number"
          min={1}
          step={1}
          inputMode="numeric"
          disabled={disabled}
          value={maxOutputTokens}
          onChange={(event) => onMaxOutputTokensChange(event.target.value)}
        />
      </label>
    </>
  );
}

/**
 * 个人连接的模型管理：管理的是「这个连接声明了什么模型」，不是远端列表的镜像。
 *
 * 自定义端点没有理由提供发现接口；即便它恰好会应答 `/models`（Volcengine Ark 就会），那个结果也不是契约——
 * 这条连接能生成什么，完全由它自己的定义声明。所以本面板直接读写声明，不依赖发现。
 *
 * 每行只显示模型 id，带四个纯图标动作：连接测试、编辑、移除与启停开关。开关写的是连接的
 * `enabledModels` 白名单（空 = 全部启用）；每行的
 * 连接测试对着整条连接发一次探针，结论由连接卡在右下角提示，本面板不声称连接是通的。
 *
 * 进行态与「凭据表单有未保存改动」的拦截都由调用方（连接卡）传入：测试本身是卡片级的动作，
 * 面板只负责把它挂到每一行的图标上。
 */
export function PersonalConnectionModels({
  card,
  kind,
  testing,
  testBlocked,
  onTest,
}: {
  card: ConnectionCard;
  /** 卡片上方的类别页签：新模型加入的类别。 */
  kind: ConnectionKind;
  /** 整条连接正在测试：每行的测试图标都转起来并禁用，避免重复发探针。 */
  testing: boolean;
  /** 凭据表单有未保存改动：测试只探存量凭证，此时按钮禁用并提示先保存。 */
  testBlocked: boolean;
  /** 发起整条连接的连通性测试；结论由连接卡在右下角提示。 */
  onTest: () => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;
  const [adding, setAdding] = useState(false);
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  // 添加表单的长度输入框；原文保留成字符串，空串表示「未声明」而不是 0。
  const [contextWindow, setContextWindow] = useState("");
  const [maxOutputTokens, setMaxOutputTokens] = useState("");
  // 用户是否手改过长度：改过就不再被后台回填覆盖。换模型 id 时复位。
  const [tokensEdited, setTokensEdited] = useState(false);
  const [editTokensEdited, setEditTokensEdited] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ModelEditDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [trialModalTarget, setTrialModalTarget] = useState<{
    modelName: string;
    kind: "image" | "video" | "tts";
  } | null>(null);

  const trialMutation = useMutation({
    mutationFn: async ({
      modelName,
      prompt,
    }: {
      modelName: string;
      kind: "image" | "video" | "tts";
      prompt?: string;
    }) => {
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      return api(`/api/me/providers/${card.id}/trials`, {
        method: "POST",
        json: {
          modelName,
          prompt,
          acknowledgedProviderCharge: true,
          requestId,
        },
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["provider-trials", card.id] });
      setTrialModalTarget(null);
    },
  });

  // 只有当连接级协议真的能服务这个类别时，模型才可以继承它。多模态连接靠逐模型协议覆盖把别的类别
  // 接出去，所以表单必须给出这个覆盖项——否则纯文本协议会把其它页签全变成死路。
  const inherits = transportStringAllowsKind(card.transport, kind);
  const protocols = transportsForKinds([kind]);
  const [transport, setTransport] = useState(() => protocols[0] ?? "");

  const models = card.declaredModels.filter((model) => model.kind === kind);
  const declaredNames = card.declaredModels.map((model) => model.modelName);

  // 长度只对文本模型有意义：图片/视频/TTS 没有「上下文长度」这个概念，渲染这两个框只会让人以为要填。
  const wantsTokens = kind === "text";
  const editDraftId = editDraft?.modelName.trim() ?? "";

  // 添加表单：新模型 id 才查（已声明的行走自己的编辑入口）。
  const addMetadata = useModelMetadata(
    card.id,
    kind,
    adding && wantsTokens ? modelName : "",
    inherits ? card.transport : transport,
    adding && wantsTokens && !isModelDeclared(card.declaredModels, kind, modelName.trim()),
  );
  // 编辑表单：只在 id 被改过时才查。没改时定义里已存的值就是权威，重查只会用推断值盖掉它。
  const editMetadata = useModelMetadata(
    card.id,
    kind,
    editingId && wantsTokens ? editDraftId : "",
    inherits ? card.transport : (editDraft?.transport ?? transport),
    editingId !== null &&
      wantsTokens &&
      editDraftId.length > 0 &&
      editDraftId !== editingId &&
      !isModelDeclared(card.declaredModels, kind, editDraftId),
  );

  // 回填只写用户没动过的框：一边填一边被后台结果冲掉是最难解释的一类界面行为。
  // 依赖里带 `resolvedFor`：换了模型 id 就要重新回填，哪怕新数据恰好是同一个对象
  // （缓存命中时就是这样）——只盯着数据身份会漏掉「用户换了 id」这件事本身。
  useEffect(() => {
    if (addMetadata.resolvedFor.length === 0) return;
    const resolved = addMetadata.data?.metadata;
    if (!resolved || tokensEdited) return;
    setContextWindow(tokenInputValue(resolved.contextWindow));
    setMaxOutputTokens(tokenInputValue(resolved.maxOutputTokens));
  }, [addMetadata.data, addMetadata.resolvedFor, tokensEdited]);

  useEffect(() => {
    if (editMetadata.resolvedFor.length === 0) return;
    const resolved = editMetadata.data?.metadata;
    if (!resolved || editTokensEdited) return;
    setEditDraft((draft) =>
      draft === null
        ? draft
        : {
            ...draft,
            contextWindow: tokenInputValue(resolved.contextWindow),
            maxOutputTokens: tokenInputValue(resolved.maxOutputTokens),
          },
    );
  }, [editMetadata.data, editMetadata.resolvedFor, editTokensEdited]);

  /** 添加表单的回填提示；没在查也没有结论时返回 null，不渲染空行。 */
  const addMetadataNotice = (() => {
    if (!adding || !wantsTokens) return null;
    const target = modelName.trim();
    if (target.length === 0) return null;
    // 防抖还没落地、或请求在途：说「正在拉取」，绝不沿用上一个 id 的结论。
    if (addMetadata.resolvedFor !== target || addMetadata.isFetching) {
      return { tone: "muted" as const, text: t.connectionsMetadataFetching };
    }
    const resolved = addMetadata.data?.metadata;
    return resolved ? metadataHint(resolved.source, t) : null;
  })();
  /** 编辑表单的回填提示；id 没改过就不查也不提示——那时定义里已存的值就是权威。 */
  const editMetadataNotice = (() => {
    if (!wantsTokens || editDraftId.length === 0 || editDraftId === editingId) return null;
    if (editMetadata.resolvedFor !== editDraftId || editMetadata.isFetching) {
      return { tone: "muted" as const, text: t.connectionsMetadataFetching };
    }
    const resolved = editMetadata.data?.metadata;
    return resolved ? metadataHint(resolved.source, t) : null;
  })();

  // 两个长度框里有没有超出值域的值。有就拦下提交并说明原因，而不是发一个必然被服务端拒掉的定义。
  const addTokensInvalid =
    wantsTokens && (tokenInputOutOfRange(contextWindow) || tokenInputOutOfRange(maxOutputTokens));
  const editTokensInvalid =
    wantsTokens &&
    editDraft !== null &&
    (tokenInputOutOfRange(editDraft.contextWindow) ||
      tokenInputOutOfRange(editDraft.maxOutputTokens));
  const tokensRangeText = interpolateMessage(t.connectionsTokenRangeInvalid, {
    max: CONNECTION_MODEL_TOKEN_MAX,
  });

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
  });
  const currentDefault = defaults.data?.defaults?.[kind];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
    queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
    queryClient.invalidateQueries({ queryKey: ["creationModelCatalog"] });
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
      setContextWindow("");
      setMaxOutputTokens("");
      setTokensEdited(false);
      setEditTokensEdited(false);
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
        // 非文本类别不带长度：schema 会忽略，但带上会让「未声明」和「声明为默认值」在往返里混淆。
        ...(wantsTokens
          ? {
              contextWindow: parseTokenInput(contextWindow),
              maxOutputTokens: parseTokenInput(maxOutputTokens),
            }
          : {}),
      }),
    });
  };

  /** 进入编辑态：显示名与 id 相同时留空（占位即 id），协议默认取本类别可用协议的第一项。 */
  const startEdit = (model: DeclaredConnectionModel) => {
    setError(null);
    setAdding(false);
    setEditingId(model.modelName);
    setEditTokensEdited(false);
    setEditDraft({
      modelName: model.modelName,
      name: model.name === model.modelName ? "" : model.name,
      transport: model.transport ?? protocols[0] ?? card.transport,
      contextWindow: tokenInputValue(model.contextWindow),
      maxOutputTokens: tokenInputValue(model.maxOutputTokens),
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
            contextWindow: parseTokenInput(editDraft.contextWindow),
            maxOutputTokens: parseTokenInput(editDraft.maxOutputTokens),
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
   * 若当前连接配置了 enabledModels 白名单且包含被删模型，同一次 PUT 将其从白名单中移出，避免留下悬空条目。
   */
  const removeModel = (id: string) => {
    setError(null);
    const enabledModels =
      card.enabledModels.length > 0 && card.enabledModels.includes(id)
        ? card.enabledModels.filter((name) => name !== id)
        : undefined;
    save.mutate({
      models: withModelRemoved(card.declaredModels, kind, id),
      enabledModels,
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
                          onChange={(event) => {
                            // 换 id 等于换模型：已填的长度不再是这个模型的值，复位让查询重新回填。
                            setEditTokensEdited(false);
                            setEditDraft({ ...draft, modelName: event.target.value });
                          }}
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
                      {wantsTokens && (
                        <TokenLengthFields
                          contextWindow={draft.contextWindow}
                          maxOutputTokens={draft.maxOutputTokens}
                          onContextWindowChange={(value) => {
                            setEditTokensEdited(true);
                            setEditDraft({ ...draft, contextWindow: value });
                          }}
                          onMaxOutputTokensChange={(value) => {
                            setEditTokensEdited(true);
                            setEditDraft({ ...draft, maxOutputTokens: value });
                          }}
                          disabled={save.isPending}
                          t={t}
                        />
                      )}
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
                          disabled={
                            save.isPending || id.length === 0 || duplicate || editTokensInvalid
                          }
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
                    <div className="flex flex-wrap items-center gap-2 text-12">
                      {editMetadataNotice && (
                        <span className={METADATA_TONE_CLASS[editMetadataNotice.tone]}>
                          {editMetadataNotice.text}
                        </span>
                      )}
                      {duplicate && (
                        <span className="text-status-danger-fg">
                          {t.connectionsModelAlreadyAdded}
                        </span>
                      )}
                      {editTokensInvalid && (
                        <span className="text-status-danger-fg">{tokensRangeText}</span>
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
              // 长度摘要：只有声明过长度的行才有内容，没声明的行不渲染这一段。
              const tokenSummary = modelTokenSummary(model, {
                context: t.connectionsTokenContextShort,
                output: t.connectionsTokenOutputShort,
              });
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
                    {/* 长度摘要紧贴 id 之后、动作之前：它是这一行的属性，不是可点的动作。 */}
                    {tokenSummary !== "" && (
                      <span className="shrink-0 text-11 text-fg-muted">{tokenSummary}</span>
                    )}
                    <span className="connection-model-tools flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0"
                        title={testBlocked ? t.connectionsSaveFirst : t.connectionsTest}
                        aria-label={`${t.connectionsTest} ${model.modelName}`}
                        disabled={testing || testBlocked}
                        onClick={onTest}
                      >
                        <PlugZap
                          size={13}
                          aria-hidden="true"
                          className={testing ? "animate-pulse" : ""}
                        />
                      </button>
                      {(kind === "image" || kind === "video" || kind === "tts") && (
                        <ProviderTrialButton
                          dirty={testBlocked}
                          lastTestOk={card.testOk}
                          enabled={enabled}
                          hasActiveTrial={false}
                          modelName={model.modelName}
                          onClick={() => setTrialModalTarget({ modelName: model.modelName, kind })}
                        />
                      )}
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
                        title={t.connectionsModelRemove}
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
                </li>
              );
            })}
          </ul>
        )
      )}

      {/* 新增表单由标题右侧的按钮展开：字段加动作排在一行，新增模型是一步完成的动作。 */}
      {adding && (
        <div className="rounded-xl border border-line bg-panel p-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-36 flex-1 space-y-1">
              <span className="text-12 text-fg-muted">{t.connectionsManualModel}</span>
              <input
                className="input w-full font-mono text-12"
                value={modelName}
                onChange={(event) => {
                  // 换 id 等于换模型：旧的自动值不再是它的，清空并复位，等防抖查询回填。
                  setModelName(event.target.value);
                  setTokensEdited(false);
                  setContextWindow("");
                  setMaxOutputTokens("");
                }}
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
            {wantsTokens && (
              <TokenLengthFields
                contextWindow={contextWindow}
                maxOutputTokens={maxOutputTokens}
                onContextWindowChange={(value) => {
                  setTokensEdited(true);
                  setContextWindow(value);
                }}
                onMaxOutputTokensChange={(value) => {
                  setTokensEdited(true);
                  setMaxOutputTokens(value);
                }}
                disabled={save.isPending}
                t={t}
              />
            )}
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
              disabled={save.isPending || modelName.trim().length === 0 || addTokensInvalid}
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
                setContextWindow("");
                setMaxOutputTokens("");
                setTokensEdited(false);
                setError(null);
              }}
            >
              {t.connectionsCancel}
            </button>
          </div>
          <p className="mt-2 text-12 text-fg-subtle">{t.connectionsAddModelHint}</p>
          {addTokensInvalid && (
            <p className="mt-1 text-12 text-status-danger-fg">{tokensRangeText}</p>
          )}
          {addMetadataNotice && (
            <p className={`mt-1 text-12 ${METADATA_TONE_CLASS[addMetadataNotice.tone]}`}>
              {addMetadataNotice.text}
            </p>
          )}
        </div>
      )}

      {(kind === "image" || kind === "video" || kind === "tts") && (
        <ProviderTrialHistory providerConfigId={card.id} />
      )}

      {trialModalTarget && (
        <ProviderTrialDialog
          open={Boolean(trialModalTarget)}
          onClose={() => setTrialModalTarget(null)}
          onConfirm={(prompt) => {
            trialMutation.mutate({
              modelName: trialModalTarget.modelName,
              kind: trialModalTarget.kind,
              prompt,
            });
          }}
          modelName={trialModalTarget.modelName}
          kind={trialModalTarget.kind}
          providerId={card.id}
          loading={trialMutation.isPending}
        />
      )}

      {error && <p className="text-12 text-status-danger-fg">{error}</p>}
    </div>
  );
}
