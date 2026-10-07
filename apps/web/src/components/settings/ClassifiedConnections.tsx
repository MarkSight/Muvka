"use client";

/**
 * 设置页「模型服务」界面的 owner：四个等权类别页签、搜索与状态过滤、「我的连接」与折叠的预设区，
 * 以及添加 / 编辑抽屉。
 *
 * 数据通道：分类数据来自 {@link useConnectionsQuery}（`/api/me/providers` GET），派生规则在
 * `apiConnectionsModel`；本组件自己只发写请求并失效 query 缓存。模型发现与默认模型选择分别交给
 * `ConnectionModels`、`PersonalConnectionModels`，这里不拼模型接口。
 * 边界：任何用户（含 admin）在这页只管理一个范围——自己的个人连接；系统层连接的配置属于
 * `/api/providers/*` 那套管理界面。内置连接只能清空配置，不能删除。
 * 不变量：
 *   1. 类别页签互不串行，页签名上的数字是已配置的连接数，不是模型数；
 *   2. 模型与凭证解析没有项目级层：模型是全局默认绑定 → 首个启用 provider，凭证是
 *      个人连接 → 系统连接；不得再引入隐藏层，见
 *      docs/fixlog/20260622-模型解析折叠为单一全局默认.md；
 *   3. 密钥只在编辑表单里以服务端掩码形态出现，本组件拿不到明文，也不缓存明文。
 * 渲染状态：loading（骨架屏）、error（加载失败加重试）、empty（空类别与空搜索结果两种文案）、
 *   draft（声明了类别但还没有模型）都有；没有 permission_denied 态，范围本来就是本人。
 * 响应式：分类导航保持四列，卡片状态与操作在窄屏折行；connections.css 使用与 Tailwind md
 *   一致的断点。抽屉 `max-w-md` + `max-h-[90vh]` 内部滚动。
 * 动画：只有校验 toast 的 CSS 淡出；`prefers-reduced-motion` 下 globals.css 会关掉该动画，
 *   此时 toast 的移除完全靠这里的 5 秒定时器。`animate-pulse` / `animate-spin` 只用于加载指示，
 *   不在 globals.css 的减少动态块里（该块只覆盖侧栏过渡与 toast）。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { api, requestJson } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  type ConnectionInputAdvice,
  type ConnectionKind,
  PROVIDER_CONCURRENCY_MAX,
  PersonalProviderDefinitionInputSchema,
  type TransportKind,
  buildPersonalProviderDefinition,
  connectionKindsForDefinition,
  personalProviderEndpointDefaults,
  personalProviderInputs,
  transportsForKinds,
} from "@markartland/shared";
import { useIsFetching, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AudioLines,
  ChevronDown,
  Film,
  Image,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Type,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ComfyWorkflowImport } from "./ComfyWorkflowImport";
import { ConnectionEndpointFields } from "./ConnectionEndpointFields";
import { ConnectionModels } from "./ConnectionModels";
import { PersonalConnectionModels } from "./PersonalConnectionModels";
import {
  type ConnectionCard,
  type ConnectionReferenceDto,
  type ConnectionStatusFilter,
  type ConnectionsResponse,
  type DeleteBlockedBody,
  buildConnectionCards,
  connectionCountsByKind,
  emptyDraft,
  filterConnectionCards,
  missingRequiredInputKeys,
  parseModelLines,
  personalDefinitionUpdate,
  resolveSubmittedInputs,
  transportLabel,
  useConnectionsQuery,
} from "./apiConnectionsModel";
import { providerInputAttributes } from "./providerInputState";
import "./connections.css";

const KIND_ICONS = { text: Type, image: Image, video: Film, tts: AudioLines };

/**
 * 分类连接视图的主体：页签切类别，过滤行收窄，已配置的连接排在前面，未配置的作为预设另起一段，
 * 添加与编辑都走抽屉。
 *
 * 几条不能破的范围规则：每个用户（含 admin）只管自己那份个人连接；页签只显示该类别自己的行；
 * 内置连接只能清空配置，不能删除。
 */
export function ClassifiedConnections() {
  const { t, locale } = useI18n();
  const [kind, setKind] = useState<ConnectionKind>("text");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<ConnectionStatusFilter>("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // 测试连接 的输入诊断（把 URL 粘进了密钥框之类）挂在视口右下的 toast 里，不占卡片面板——
  // 面板里只留 未连接 这一句结论。toast 归本组件所有（同一时间只有一条，新的顶掉旧的），
  // 因为全局反馈栈按设计位于 modal 层之下，而这张卡片活在原生 <dialog> 的 top layer 里，
  // 全局 toast 会被压在弹窗下面看不见；这里的 z-[70] 与添加抽屉的校验 toast 同阶。
  // `apply` 带回发起测试那张卡片的表单回填器，供 suggestion 的 改用 按钮调用。
  const [adviceToast, setAdviceToast] = useState<{
    key: number;
    advice: ConnectionInputAdvice[];
    apply: (advice: ConnectionInputAdvice) => void;
  } | null>(null);
  const adviceToastKey = useRef(0);
  const adviceToastTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (adviceToastTimer.current !== null) window.clearTimeout(adviceToastTimer.current);
    },
    [],
  );
  const showAdviceToast = (
    advice: ConnectionInputAdvice[],
    apply: (advice: ConnectionInputAdvice) => void,
  ) => {
    // 新诊断顶掉上一条：先清旧定时器，否则旧的到点会把新提示一起关掉。
    if (adviceToastTimer.current !== null) window.clearTimeout(adviceToastTimer.current);
    adviceToastKey.current += 1;
    setAdviceToast({ key: adviceToastKey.current, advice, apply });
    adviceToastTimer.current = window.setTimeout(() => setAdviceToast(null), VALIDATION_TOAST_MS);
  };

  const query = useConnectionsQuery();
  const data = query.data;

  const counts = useMemo(() => (data ? connectionCountsByKind(data) : null), [data]);
  const cards = useMemo(() => (data ? buildConnectionCards(data, kind) : []), [data, kind]);
  const visible = useMemo(
    () => filterConnectionCards(cards, { kind, search, status }),
    [cards, kind, search, status],
  );
  const mine = visible.filter((card) => card.configured);
  const presets = visible.filter((card) => !card.configured);
  const filtered = search.trim().length > 0 || status !== "all";

  if (!data && query.isLoading) {
    // 加载态给骨架屏，不出现空白面板（D-009）。
    return (
      <div className="space-y-3">
        <div className="h-9 w-64 animate-pulse rounded-lg bg-surface/60" />
        <div className="h-24 animate-pulse rounded-xl border border-line bg-surface/40" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="space-y-2">
        <p className="text-13 text-status-danger-fg">{t.connectionsLoadFailed}</p>
        <button type="button" className="btn-ghost" onClick={() => void query.refetch()}>
          {t.connectionsRetry}
        </button>
      </div>
    );
  }

  return (
    <div className="connections-workspace space-y-6">
      <header className="space-y-2 pr-8">
        <h2 className="text-18 font-medium tracking-tight text-fg-heading">
          {commerceText(locale, "apiConnections")}
        </h2>
        <p className="text-14 leading-relaxed text-fg-muted">{t.connectionsScopeHint}</p>
      </header>

      {/* 四个等权类别页签；计数挂在页签名后面（D-001）。 */}
      <div
        role="tablist"
        aria-label={commerceText(locale, "apiConnections")}
        className="connection-tabs grid grid-cols-4 gap-1 rounded-xl border border-line bg-surface/60 p-1"
      >
        {CONNECTION_KINDS.map((entry) => {
          const active = entry === kind;
          const Icon = KIND_ICONS[entry];
          return (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={`flex min-w-0 items-center justify-center gap-2 rounded-lg px-2 py-3 text-13 transition-colors ${
                active
                  ? "bg-panel font-medium text-accent-fg"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
              onClick={() => setKind(entry)}
              onKeyDown={(event) => {
                const index = CONNECTION_KINDS.indexOf(entry);
                const nextIndex =
                  event.key === "ArrowRight"
                    ? (index + 1) % CONNECTION_KINDS.length
                    : event.key === "ArrowLeft"
                      ? (index + CONNECTION_KINDS.length - 1) % CONNECTION_KINDS.length
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? CONNECTION_KINDS.length - 1
                          : null;
                if (nextIndex === null) return;
                event.preventDefault();
                setKind(CONNECTION_KINDS[nextIndex] ?? entry);
                event.currentTarget.parentElement
                  ?.querySelectorAll<HTMLButtonElement>("[role=tab]")
                  [nextIndex]?.focus();
              }}
            >
              <Icon size={16} className="shrink-0 max-sm:hidden" aria-hidden="true" />
              {t[`connectionKind_${entry}`]}
              {counts ? (
                <span
                  className={`connection-count ${active ? "bg-accent-soft text-accent-fg" : "bg-panel text-fg-subtle"}`}
                >
                  {counts[entry]}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {kind === "tts" && <p className="text-12 text-fg-subtle">{t.connectionsTabHint}</p>}

      <div className="connection-toolbar flex flex-wrap items-center gap-3">
        <label className="connection-search flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line bg-panel px-3">
          <Search size={16} className="shrink-0 text-fg-subtle" aria-hidden="true" />
          <input
            className="min-w-0 w-full bg-transparent py-2.5 text-13 text-fg outline-none"
            aria-label={t.connectionsSearchPlaceholder}
            placeholder={t.connectionsSearchPlaceholder}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          className="input w-28 shrink-0"
          value={status}
          onChange={(event) => setStatus(event.target.value as ConnectionStatusFilter)}
          aria-label={t.connectionsFilterAll}
        >
          <option value="all">{t.connectionsFilterAll}</option>
          <option value="configured">{t.connectionsFilterConfigured}</option>
          <option value="enabled">{t.connectionsFilterEnabled}</option>
        </select>
        <button type="button" className="btn btn-secondary" onClick={() => setAdding(true)}>
          <Plus size={15} aria-hidden="true" />
          {t.connectionsAdd}
        </button>
      </div>

      {visible.length === 0 && (
        <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-13 text-fg-subtle">
          {filtered ? t.connectionsSearchEmpty : t.connectionsEmptyKind}
        </p>
      )}

      {mine.length > 0 && (
        <section className="space-y-3">
          {mine.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
              onExpand={() => setEditing(card.id)}
              onDeleted={() => setEditing(null)}
              onTestAdvice={showAdviceToast}
            />
          ))}
        </section>
      )}

      {presets.length > 0 && (
        <section className="space-y-3">
          {presets.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
              onExpand={() => setEditing(card.id)}
              onDeleted={() => setEditing(null)}
              onTestAdvice={showAdviceToast}
            />
          ))}
        </section>
      )}

      {adding && (
        <AddConnectionDrawer
          kind={kind}
          onClose={() => setAdding(false)}
          onSaved={() => setAdding(false)}
        />
      )}

      {/* 诊断 toast 钉在视口右下、设置弹窗内容之上；CSS 动画先保持约 3.5s 再淡出，5s 内消失。 */}
      {adviceToast && (
        <div className="pointer-events-none fixed right-4 bottom-4 z-[70]">
          <div
            key={adviceToast.key}
            role="alert"
            className="validation-toast pointer-events-auto max-w-sm space-y-1.5 rounded-xl border border-status-warning-border bg-status-warning-soft px-4 py-3 text-12 text-status-warning-fg shadow-menu"
          >
            {adviceToast.advice.map((advice) => (
              <p key={`${advice.key}-${advice.reason}`}>
                <span className="font-medium">{advice.key}</span>
                {" · "}
                {advice.message}
                {advice.suggestion ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="underline underline-offset-2"
                      onClick={() => {
                        adviceToast.apply(advice);
                        setAdviceToast(null);
                      }}
                    >
                      {t.connectionsAdviceApply} {advice.suggestion}
                    </button>
                  </>
                ) : null}
              </p>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * DELETE 返回 409 `provider_in_use` 时抛出，带着阻塞引用一起走——面板因此能列出「还有谁在指向
 * 这条连接」，而不是一句笼统的使用中提示（对应 D-006 的可执行摘要）。
 * `message` 固定写 `provider_in_use`，视图靠类型判断而不是字符串来识别它。
 */
class DeleteBlockedError extends Error {
  readonly references: ConnectionReferenceDto[];
  constructor(references: ConnectionReferenceDto[]) {
    super("provider_in_use");
    this.references = references;
  }
}

/**
 * 一行连接。已配置 / 已启用 / 测试结果在界面上是三件独立的展示（D-001），不用一个勾选框代替
 * 三者；状态也不只靠颜色传达，文字标签始终渲染，色块只是辅助。
 */
function ConnectionCardRow({
  card,
  kind,
  expanded,
  onToggle,
  onExpand,
  onDeleted,
  onTestAdvice,
}: {
  card: ConnectionCard;
  kind: ConnectionKind;
  expanded: boolean;
  onToggle: () => void;
  /** 只展开面板、不切换开关：被拦下的删除需要展开面板才能显示引用列表。 */
  onExpand: () => void;
  onDeleted: () => void;
  /**
   * 测试连接给出的输入诊断（advice）交给宿主组件的右下角 toast 呈现；`apply` 是本卡片
   * 表单的回填器，供 suggestion 的 改用 按钮把建议值写进输入框。
   */
  onTestAdvice: (
    advice: ConnectionInputAdvice[],
    apply: (advice: ConnectionInputAdvice) => void,
  ) => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const apiBase = "/api/me/providers";
  // 启用连接（自动拉取）与 保存连接 旁边的 拉取模型 按钮都会把这个值加一；拉取失败由
  // ConnectionModels 内部静默处理。
  const [autoFetchKey, setAutoFetchKey] = useState(0);
  // 还有谁在指向这条连接，来自删除路由的 409 body。
  const [blockedBy, setBlockedBy] = useState<ConnectionReferenceDto[]>([]);
  // 按钮的进行态直接读模型列表查询的 fetching 状态（前缀匹配 key，该 provider 任意 kind
  // 或 nonce 都算）。
  const pullingModels = useIsFetching({ queryKey: ["connection-models", card.id] }) > 0;

  const save = useMutation({
    mutationFn: (body: unknown) => api(`${apiBase}/${card.id}`, { method: "PUT", json: body }),
    onSuccess: (_result, variables) => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
      if ((variables as { enabled?: boolean } | undefined)?.enabled) {
        setAutoFetchKey((key) => key + 1);
      }
    },
    onError: () => {
      // 行头启用开关从折叠行发起，失败本会悄无声息；主动展开面板让下面的错误条显形
      // （对齐删除被拦时 onExpand() 的做法）。
      onExpand();
    },
  });

  // 测试连接只探测已保存的版本（路由读的是存量凭证），所以 URL / 密钥表单有未保存改动时
  // 按钮禁用——拿没保存的值出结论，等于验证了一条还不存在的连接。
  const test = useMutation({
    mutationFn: () =>
      api<{
        status: { state: "connected" | "disconnected" | "unknown"; detail: string };
        inputAdvice?: ConnectionInputAdvice[];
      }>(`${apiBase}/${card.id}/test`, { method: "POST" }),
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
      // 诊断（为什么连不上：字段填错了什么）走右下角 toast；面板里只保留 未连接 的结论。
      if (result.inputAdvice?.length) {
        onTestAdvice(result.inputAdvice, (advice) => applyAdviceRef.current?.(advice));
      }
    },
  });
  const [credentialsDirty, setCredentialsDirty] = useState(false);
  /** Set by ConnectionCredentialsForm so a test advice can pre-fill the fix. */
  const applyAdviceRef = useRef<((advice: ConnectionInputAdvice) => void) | null>(null);

  const remove = useMutation({
    mutationFn: async () => {
      // 用 requestJson 而不是 api()：409 body 里带着被拦提示要渲染的引用摘要。
      const result = await requestJson<null, DeleteBlockedBody>(`${apiBase}/${card.id}`, {
        method: "DELETE",
      });
      if (!result.ok) {
        if (result.failure.status === 409 && result.failure.body?.references) {
          throw new DeleteBlockedError(result.failure.body.references);
        }
        throw new Error(result.failure.body?.error ?? `request_failed_${result.failure.status}`);
      }
      return null;
    },
    onSuccess: () => {
      onDeleted();
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
    },
    onError: (error) => {
      setBlockedBy(error instanceof DeleteBlockedError ? error.references : []);
      // 引用摘要渲染在展开面板里；从折叠行的垃圾桶发起的删除本来会静默失败，所以这里
      // 主动展开面板，把被拦的原因摆出来。
      onExpand();
    },
  });

  // 只有行上的垃圾桶图标会发起删除；删除会不可逆地清掉已存密钥，所以先确认。
  const handleDelete = async () => {
    if (!(await confirm({ message: t.connectionsDeleteConfirm, destructive: true }))) {
      return;
    }
    setBlockedBy([]);
    remove.mutate();
  };

  return (
    <div
      className={`connection-card rounded-xl border ${expanded ? "border-line-strong" : "border-line"}`}
    >
      <div className="connection-card-header">
        <span
          className={`connection-avatar ${card.enabled ? "bg-accent-soft text-accent-fg" : "bg-surface text-fg-muted"}`}
          aria-hidden="true"
        >
          {card.name.slice(0, 2)}
        </span>
        {/* 启用开关是连接自身的属性，放在行头名字前面，一拨就保存。右侧的
            已启用/未启用 文字状态照旧保留；aria-label 让裸勾选框在屏幕阅读器里有名字。 */}
        <input
          type="checkbox"
          className="connection-enable shrink-0"
          aria-label={t.connectionsEnable}
          checked={card.enabled}
          disabled={save.isPending}
          onChange={(event) => save.mutate({ enabled: event.target.checked })}
        />
        <button
          type="button"
          className="connection-identity min-w-0 text-left"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="block truncate text-14 font-medium text-fg-heading">{card.name}</span>
          <span className="mt-1 block truncate text-12 text-fg-subtle">
            {transportLabel(card.transport, (key) => t[key as keyof typeof t])}
          </span>
        </button>

        <div className="connection-card-actions">
          {/* 个人连接可以直接从行上删除；内置连接永远不显示这个图标，它的配置只能
            清空不能删。 */}
          {card.origin === "personal" && (
            <button
              type="button"
              className="btn-ghost btn-xs shrink-0 text-status-danger-fg"
              title={t.connectionsDelete}
              aria-label={t.connectionsDelete}
              disabled={remove.isPending}
              onClick={handleDelete}
            >
              <Trash2 size={13} aria-hidden="true" />
            </button>
          )}

          <div className="connection-statuses">
            {/* 三个互相独立的状态标签，一律用文字。 */}
            <span
              className={`chip shrink-0 ${
                card.configured
                  ? "bg-status-success-soft text-status-success-fg"
                  : "bg-chip text-fg-muted"
              }`}
            >
              {card.configured ? t.connectionsStatusConfigured : t.connectionsStatusNotConfigured}
            </span>
            <span
              className={`chip shrink-0 ${
                card.enabled
                  ? "bg-status-success-soft text-status-success-fg"
                  : "bg-chip text-fg-muted"
              }`}
            >
              {card.enabled ? t.enabled : t.notEnabledLabel}
            </span>
            <span
              className={`chip shrink-0 ${
                card.testOk === null
                  ? "bg-chip text-fg-muted"
                  : card.testOk
                    ? "bg-status-success-soft text-status-success-fg"
                    : "bg-status-danger-soft text-status-danger-fg"
              }`}
            >
              {card.testOk === null
                ? t.connectionsUntested
                : card.testOk
                  ? t.connectionsTestOk
                  : t.connectionsNotConnected}
            </span>

            {/* 原来这里放已声明模型数（「2 个文本模型」/「待添加模型」）。它和展开面板里的
            真实模型列表重复，所以行尾现在只到三个状态标签为止。 */}
          </div>
          <button
            type="button"
            className="connection-manage btn-ghost btn-sm"
            onClick={onToggle}
            aria-expanded={expanded}
          >
            {t.connectionsManage}
            <ChevronDown size={14} aria-hidden="true" className={expanded ? "rotate-180" : ""} />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="connection-card-body border-t border-line bg-surface/40 p-5">
          <div className="space-y-5">
            {card.inputs.length > 0 && (
              <ConnectionCredentialsForm
                card={card}
                kind={kind}
                onDirtyChange={setCredentialsDirty}
                applyRef={applyAdviceRef}
                trailing={
                  // 模型发现只留给内置连接：预设带的是厂商真实端点，能列出模型；
                  // 个人连接的模型由 owner 手写声明，见 PersonalConnectionModels。
                  <>
                    {card.configured && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-2.5"
                        disabled={test.isPending || credentialsDirty}
                        title={credentialsDirty ? t.connectionsSaveFirst : undefined}
                        onClick={() => test.mutate()}
                      >
                        <PlugZap
                          size={12}
                          aria-hidden="true"
                          className={test.isPending ? "animate-pulse" : ""}
                        />
                        {test.isPending ? t.connectionsTestRunning : t.connectionsTest}
                      </button>
                    )}
                    {card.configured && card.origin === "builtin" ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-2.5"
                        title={commerceText(locale, "discoverModels")}
                        disabled={pullingModels || !card.capabilities.includes(kind)}
                        onClick={() => setAutoFetchKey((key) => key + 1)}
                      >
                        <RefreshCw size={12} className={pullingModels ? "animate-spin" : ""} />
                        {commerceText(locale, "discoverModels")}
                      </button>
                    ) : null}
                  </>
                }
              />
            )}

            {/* 测试连接回答的是「这条连接能不能连上」，两种来源都适用——也只有它能把卡片
                  从 未测试 挪走。它探测已保存的版本，所以未保存的改动会带理由地拦住它，
                  而不是给出一个过期的结论。 */}
            {!card.configured && card.inputs.length === 0 && card.origin === "personal" && (
              <p className="rounded-lg border border-dashed border-line px-3 py-2 text-12 text-fg-subtle">
                {t.connectionsStatusNotConfigured}
              </p>
            )}
            {credentialsDirty && (
              <p className="text-12 text-status-warning-fg">{t.connectionsSaveFirst}</p>
            )}

            {test.data && (
              <p
                className={`rounded-lg border px-2.5 py-1.5 text-12 ${
                  test.data.status.state === "connected"
                    ? "border-status-success-border bg-status-success-soft text-status-success-fg"
                    : test.data.status.state === "disconnected"
                      ? "border-status-danger-border bg-status-danger-soft text-status-danger-fg"
                      : "border-line text-fg-subtle"
                }`}
              >
                {test.data.status.state === "connected"
                  ? t.connectionsTestOk
                  : test.data.status.state === "disconnected"
                    ? t.connectionsNotConnected
                    : t.connectionsTestUnknown}
              </p>
            )}
            {test.isError && (
              <p className="rounded-lg border border-status-danger-border bg-status-danger-soft px-2.5 py-1.5 text-12 text-status-danger-fg">
                {t.connectionsTestFailed}
                {test.error instanceof Error && test.error.message
                  ? ` · ${test.error.message}`
                  : ""}
              </p>
            )}

            {card.capabilities.length > 1 && (
              <p className="text-12 text-fg-subtle">
                {t.connectionsCapabilities}:{" "}
                {card.capabilities.map((entry) => t[`connectionKind_${entry}`]).join("、")}
              </p>
            )}

            {card.configured &&
              card.transport === "comfyui" &&
              (kind === "image" || kind === "video") && <ComfyWorkflowImport kind={kind} />}

            {card.configured && (
              <section className="connection-models-section space-y-3 border-t border-line pt-5">
                {/* 个人连接的面板自带「模型列表」标题，添加动作在右侧；内置连接的发现列表
                    只用普通标题。 */}
                {card.origin === "personal" ? (
                  <PersonalConnectionModels card={card} kind={kind} />
                ) : (
                  <>
                    <h4 className="text-14 font-medium text-fg">{t.connectionsStepModels}</h4>
                    <ConnectionModels
                      providerId={card.id}
                      supportedKinds={card.capabilities}
                      kind={kind}
                      autoFetchKey={autoFetchKey}
                      visionByModel={card.visionByModel}
                    />
                  </>
                )}
              </section>
            )}

            {/* 删除入口只有行上的垃圾桶图标；这段页脚只报告失败——被拦下的删除（409）
                已经展开面板，用下面的引用摘要说明原因。 */}
            {(save.isError || remove.isError) && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                {save.isError && (
                  <p className="text-12 text-status-danger-fg">{t.connectionsSaveKeepDraft}</p>
                )}
                {remove.isError && (
                  <div className="space-y-1 text-12 text-status-warning-fg">
                    <span>
                      {blockedBy.length > 0
                        ? t.connectionsDeleteBlocked
                        : t.connectionsDeleteFailed}
                    </span>
                    {blockedBy.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-4 text-fg-muted">
                        {blockedBy.map((ref) => (
                          <li key={`${ref.kind}-${ref.id}`}>
                            {ref.href ? (
                              <a className="underline" href={ref.href}>
                                {t[`connectionRef_${ref.kind}`]}
                                {ref.label ? `：${ref.label}` : ""}
                              </a>
                            ) : (
                              <>
                                {t[`connectionRef_${ref.kind}`]}
                                {ref.label ? `：${ref.label}` : ""}
                              </>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {/* 渲染在展开面板之外，这样从折叠行的垃圾桶发起删除时，确认对话框同样能弹出来。 */}
      {dialog}
    </div>
  );
}

/** 并发输入框文本 → 覆盖值：空串或非法值都视为「不覆盖」(null)，范围收敛到 1..上限。 */
function parseConcurrency(text: string): number | null {
  const value = Number.parseInt(text, 10);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(value, PROVIDER_CONCURRENCY_MAX);
}

/**
 * 管理面板里的 URL / 密钥编辑器。只渲染定义声明过的输入项，所以提交时不可能带上 API 会拒的 key。
 * 标了 `fixed` 的项（内置厂商的官方 baseUrl）归定义所有——既不渲染也不随提交发出，运行时从定义
 * 本身取值。
 * 已保存的 API key 回显成服务端的掩码；提交掩码（或提交空值）在服务端表示保留原密钥，所以没动过的
 * key 不会被覆盖。明文只在用户新输入的那一刻存在于本组件的 state 里。
 */
function ConnectionCredentialsForm({
  card,
  kind,
  trailing,
  onDirtyChange,
  applyRef,
}: {
  card: ConnectionCard;
  kind: ConnectionKind;
  /** 渲染在 保存连接 之后——测试连接 / 拉取模型 两个次级动作。 */
  trailing?: React.ReactNode;
  /**
   * 报告表单里有没有服务端还没见过的改动，让卡片能带理由地拦住 测试连接（它探测已保存的
   * 版本），而不是给一条还不存在的连接出结论。
   */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Lets a test-verdict advice (e.g. "your base URL already contains the
   * submit path — use this") write the corrected value into the form, so the
   * user can review and save it rather than retyping a URL by hand.
   */
  applyRef?: React.MutableRefObject<((advice: ConnectionInputAdvice) => void) | null>;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const apiBase = "/api/me/providers";
  const editableInputs = card.inputs.filter((input) => !input.fixed);
  const savedValues = () =>
    Object.fromEntries(
      editableInputs.map((input) => [input.key, card.inputValues[input.key] ?? ""]),
    );
  const [values, setValues] = useState<Record<string, string>>(savedValues);
  // 并发覆盖：空串 = 沿用 provider 默认；只在用户改动后才随提交发出。
  const [savedConcurrency, setSavedConcurrency] = useState(
    card.concurrencyOverride === null ? "" : String(card.concurrencyOverride),
  );
  const [concurrency, setConcurrency] = useState(savedConcurrency);
  const concurrencyDirty = concurrency !== savedConcurrency;
  const [endpoints, setEndpoints] = useState(card.endpoints);
  const [savedEndpoints, setSavedEndpoints] = useState(card.endpoints);
  const endpointsDirty =
    card.origin === "personal" && JSON.stringify(endpoints) !== JSON.stringify(savedEndpoints);

  const saved = savedValues();
  const dirty =
    endpointsDirty ||
    concurrencyDirty ||
    editableInputs.some((input) => (values[input.key] ?? "") !== (saved[input.key] ?? ""));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Expose the advice applier to the card. Only fields this form actually
  // renders are writable: a `fixed` input (a cloud vendor's official base URL)
  // is definition-owned and has no field, so an advice about it is shown but
  // never auto-applied.
  useEffect(() => {
    if (!applyRef) return;
    applyRef.current = (advice) => {
      const target = advice.suggestion ? advice.key : null;
      if (!target || !editableInputs.some((input) => input.key === target)) return;
      setValues((current) => ({ ...current, [target]: advice.suggestion as string }));
    };
    return () => {
      applyRef.current = null;
    };
  }, [applyRef, editableInputs]);

  const save = useMutation({
    mutationFn: (variables: {
      inputValues: Record<string, string>;
      concurrency?: number | null;
    }) => {
      const definitionUpdate = endpointsDirty
        ? personalDefinitionUpdate({ ...card, endpoints }, card.declaredModels)
        : null;
      if (endpointsDirty && !definitionUpdate) throw new Error("invalid_input");
      return api(`${apiBase}/${card.id}`, {
        method: "PUT",
        json: {
          inputValues: variables.inputValues,
          ...(variables.concurrency !== undefined ? { concurrency: variables.concurrency } : {}),
          ...definitionUpdate,
        },
      });
    },
    onSuccess: (data, variables) => {
      // 用服务端返回的新掩码重置本地表单：否则刚输入的明文与新掩码恒不相等，
      // dirty 永远卡 true，把「测试连接」永久禁用（2026-09-26 全仓审查）；
      // 明文也不应滞留在组件 state 里。
      const masked = (
        data as { config?: { inputValues?: Record<string, string> } | null } | undefined
      )?.config?.inputValues;
      if (masked) setValues({ ...savedValues(), ...masked });
      if (variables.concurrency !== undefined) {
        setSavedConcurrency(variables.concurrency === null ? "" : String(variables.concurrency));
      }
      setSavedEndpoints(endpoints);
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const inputLabel = (key: string, fallback: string | undefined) =>
    key === "baseUrl"
      ? t.connectionsBaseUrl
      : key === "apiKey"
        ? t.connectionsApiKey
        : (fallback ?? key);

  return (
    <div className="connection-credentials space-y-4">
      <h4 className="text-14 font-medium text-fg">{t.connectionsStepDetails}</h4>
      {/* 两列网格，面板因此是自上而下读的，而不是五条通栏行叠起来；长 URL 单独占一整行。 */}
      <div className="grid gap-4">
        {editableInputs.map((input) => {
          return (
            <label key={input.key} className="block min-w-0 space-y-2">
              <span className="text-12 font-medium text-fg-muted">
                {inputLabel(input.key, input.label)}
              </span>
              <input
                className="input w-full"
                type={input.type === "password" ? "password" : "text"}
                placeholder={
                  input.type === "password"
                    ? t.connectionsSecretKeep
                    : input.key === "baseUrl"
                      ? card.defaultBaseUrl
                      : ""
                }
                value={values[input.key] ?? ""}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [input.key]: event.target.value }))
                }
                {...providerInputAttributes(card.id, input)}
              />
            </label>
          );
        })}
      </div>

      <label className="block min-w-0 space-y-2">
        <span className="text-12 font-medium text-fg-muted">{t.connectionsConcurrency}</span>
        <input
          className="input w-full"
          type="number"
          inputMode="numeric"
          min={1}
          max={PROVIDER_CONCURRENCY_MAX}
          step={1}
          placeholder={String(card.defaultConcurrency)}
          value={concurrency}
          onChange={(event) => setConcurrency(event.target.value)}
        />
      </label>
      {/* 生效值放在 label 之外，避免污染输入框的可访问名称。 */}
      <p className="-mt-2 text-12 text-fg-subtle">
        {interpolateMessage(t.connectionsConcurrencyEffective, {
          n: concurrencyDirty
            ? (parseConcurrency(concurrency) ?? card.defaultConcurrency)
            : card.effectiveConcurrency,
          source: (
            concurrencyDirty
              ? parseConcurrency(concurrency) !== null
              : card.concurrencySource === "personal"
          )
            ? t.connectionsConcurrencySourcePersonal
            : t.connectionsConcurrencySourceDefault,
        })}
      </p>

      {card.origin === "personal" && (
        <ConnectionEndpointFields
          transport={card.transport}
          endpoints={endpoints}
          onChange={setEndpoints}
          baseUrl={values.baseUrl ?? ""}
          kind={kind}
          disabled={save.isPending}
        />
      )}

      {/* 主动作行：保存连接 是主按钮，测试连接 / 拉取模型 作为次级动作并排，结论挂在右侧。 */}
      <div className="connection-form-actions flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          className="btn"
          disabled={save.isPending}
          onClick={() =>
            save.mutate({
              inputValues: resolveSubmittedInputs(
                Object.fromEntries(
                  editableInputs.map((input) => [input.key, values[input.key] ?? ""]),
                ),
                card.defaultBaseUrl,
              ),
              ...(concurrencyDirty ? { concurrency: parseConcurrency(concurrency) } : {}),
            })
          }
        >
          {save.isPending ? t.connectionsSaving : t.connectionsSave}
        </button>
        {trailing}
        {save.isSuccess && (
          <output className="text-12 text-status-success-fg">{t.connectionsSaved}</output>
        )}
        {save.isError && (
          <span className="text-12 text-status-danger-fg">{t.connectionsCredentialsFailed}</span>
        )}
      </div>
    </div>
  );
}

/**
 * 右下角 toast 从挂载到卸载的生存时长，单位 ms；添加抽屉的校验提示与测试连接的诊断提示共用。
 * CSS 动画在 70% 处（约 3.5s）开始淡出，`app/tokens.css` 的 `--motion-toast-life` 也是 5000ms，
 * 两处必须一致；提前卸载会看到动画被切断。
 * 另外 `prefers-reduced-motion` 下动画被关掉、toast 停在首帧，移除就只靠这个定时器。
 */
const VALIDATION_TOAST_MS = 5000;

/**
 * 添加流程（D-003）：只有一张自定义端点表单，不用先选模板——显示名、协议、base URL、API key，
 * 模型列表按每行一个输入框排列，添加模型 追加一个空行。保存永远新建个人定义，不会改写预设行。
 *
 * 类别固定在打开抽屉的那个页签上，协议下拉只列能服务该协议的类别。草稿不完整时保存按钮仍可点，
 * 点下去会在右下角弹一个红色校验提示，约 5 秒淡出，逐项说明缺什么（名称 / base URL / API key /
 * 至少一个模型）。新建的连接一律以停用状态保存：不自动测试、不自动计费、不悄悄改默认模型。
 */
function AddConnectionDrawer({
  kind,
  onClose,
  onSaved,
}: {
  kind: ConnectionKind;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  // 抽屉承载整份草稿：遮罩 / Esc / 取消三个关闭出口都先经过 `requestClose` 守门，
  // 草稿非空时用确认弹层拦一道，避免一次误触把已输入的内容全部丢掉。
  const { confirm, dialog } = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const firstTransport = transportsForKinds([kind])[0] ?? "";
  const [draft, setDraft] = useState(() => emptyDraft(kind, firstTransport));
  const [endpoints, setEndpoints] = useState(() =>
    personalProviderEndpointDefaults(firstTransport as TransportKind, kind),
  );
  // 每个模型一个单行输入框；空行在保存时丢弃。初始正好一行，添加模型 再追加一行。
  // 行 key 用自增 id 而不是下标，输入时 key 不随内容变化，输入框不会被重挂。
  const [modelRows, setModelRows] = useState<{ id: number; value: string }[]>([
    { id: 0, value: "" },
  ]);
  const nextRowId = useRef(1);
  // 右下角校验提示：`key` 用来重挂节点，重复点击时淡出动画会重新开始。
  const [toast, setToast] = useState<{ key: number; message: string } | null>(null);
  const toastKey = useRef(0);
  const toastTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  // 新提示顶掉上一条：先清掉旧定时器，否则旧的到点会把新提示一起关掉。
  const showValidationToast = (message: string) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastKey.current += 1;
    setToast({ key: toastKey.current, message });
    toastTimer.current = window.setTimeout(() => setToast(null), VALIDATION_TOAST_MS);
  };

  const save = useMutation({
    mutationFn: (body: unknown) => api("/api/me/providers", { method: "POST", json: body }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      onSaved();
    },
    onError: (mutationError) => {
      const message =
        mutationError instanceof Error ? mutationError.message : String(mutationError);
      // 保存失败的草稿保留（D-003）——这里只把错误翻成一句可读的提示。
      setError(
        message.includes("request_conflict")
          ? t.connectionsRevisionConflict
          : message.includes("provider_in_use")
            ? t.connectionsDuplicateModel
            : t.connectionsSaveKeepDraft,
      );
    },
  });

  const label = (key: string) => (t as Record<string, string>)[key] ?? key;

  /** 三个关闭出口（遮罩 / Esc / 取消）共用的守门：草稿非空时先确认，确认过才真的关闭。 */
  const requestClose = async () => {
    const hasDraft =
      draft.name.trim().length > 0 ||
      draft.baseUrl.trim().length > 0 ||
      draft.apiKey.trim().length > 0 ||
      modelRows.some((row) => row.value.trim().length > 0);
    if (!hasDraft || (await confirm(t.connectionsDrawerDiscardConfirm))) {
      onClose();
    }
  };

  const buildBody = (models: { kind: ConnectionKind; modelName: string }[]) => {
    const input = PersonalProviderDefinitionInputSchema.safeParse({
      name: draft.name,
      description: "",
      capabilities: draft.capabilities,
      transport: draft.transport,
      endpoints,
      inputs: [],
      models,
    });
    if (!input.success) return null;
    buildPersonalProviderDefinition(input.data, "personal_draft");
    return {
      requestId: draft.requestId,
      definition: input.data,
      inputValues: {
        baseUrl: draft.baseUrl,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
      },
      // 新建连接一律停用保存（D-003）：不自动测试、不自动计费、不悄悄改默认模型。
      enabled: false,
    };
  };

  const declaredInputs = personalProviderInputs({ inputs: [] });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      {/* 点暗色背景关闭（草稿非空时先确认），和其他设置弹窗一致。 */}
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-media-scrim"
        onClick={() => void requestClose()}
        aria-label={t.connectionsCancel}
      />
      {/* 用原生 <dialog> 拿到真正的模态语义：焦点被关在里面，Esc 关闭（D-009 无障碍）。
          `relative` 是必需的——否则 UA 样式表会把打开的 <dialog> 绝对定位到
          inset-inline-start: 0，把弹窗钉在左边缘，flex 居中就失效了。 */}
      <dialog
        open
        aria-label={t.connectionsDrawerTitle}
        className="panel relative z-10 !m-0 flex max-h-[90vh] w-full max-w-md flex-col overflow-y-auto p-4 text-fg shadow-modal"
        onCancel={(event) => {
          event.preventDefault();
          void requestClose();
        }}
      >
        <h3 className="mb-3 text-14 font-medium text-fg-heading">{t.connectionsDrawerTitle}</h3>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-12 text-fg-subtle">{t.connectionsDisplayName}</span>
            <input
              className="input w-full"
              autoComplete="off"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-12 text-fg-subtle">{t.connectionsProtocol}</span>
            <select
              className="input w-full"
              value={draft.transport}
              onChange={(event) => {
                setDraft({ ...draft, transport: event.target.value });
                setEndpoints(
                  personalProviderEndpointDefaults(event.target.value as TransportKind, kind),
                );
              }}
            >
              {[...new Set(transportsForKinds([kind]))].map((transport) => (
                <option key={transport} value={transport}>
                  {transportLabel(transport, label)}
                </option>
              ))}
            </select>
          </label>

          {/* 不预填、也不让浏览器自动填充：新连接从空白开始，URL 和密钥都当场输入
              （并接受校验）。 */}
          {declaredInputs.map((input) => (
            <label key={input.key} className="block space-y-1">
              <span className="text-12 text-fg-subtle">
                {input.key === "baseUrl" ? t.connectionsBaseUrl : t.connectionsApiKey}
              </span>
              <input
                className="input w-full"
                type={input.type === "password" ? "password" : "text"}
                autoComplete={input.type === "password" ? "new-password" : "off"}
                value={input.key === "baseUrl" ? draft.baseUrl : draft.apiKey}
                onChange={(event) =>
                  setDraft(
                    input.key === "baseUrl"
                      ? { ...draft, baseUrl: event.target.value }
                      : { ...draft, apiKey: event.target.value },
                  )
                }
              />
            </label>
          ))}

          <ConnectionEndpointFields
            transport={draft.transport}
            endpoints={endpoints}
            onChange={setEndpoints}
            baseUrl={draft.baseUrl}
            kind={kind}
            disabled={save.isPending}
          />

          {/* 每个模型一个单行输入框，添加模型 在分节右上角追加空行；空行保存时丢弃。 */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-12 text-fg-subtle">{t.connectionsStepModels}</span>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() =>
                  setModelRows((rows) => [...rows, { id: nextRowId.current++, value: "" }])
                }
              >
                <Plus size={12} aria-hidden="true" />
                {t.connectionsAddModel}
              </button>
            </div>
            {modelRows.map((row) => (
              <input
                key={row.id}
                className="input w-full font-mono text-12"
                aria-label={t.connectionsManualModel}
                placeholder={t.connectionsModelInputPlaceholder}
                autoComplete="off"
                value={row.value}
                onChange={(event) =>
                  setModelRows((rows) =>
                    rows.map((entry) =>
                      entry.id === row.id ? { ...entry, value: event.target.value } : entry,
                    ),
                  )
                }
              />
            ))}
          </div>

          {error && <p className="text-12 text-status-danger-fg">{error}</p>}

          <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <button type="button" className="btn-ghost" onClick={() => void requestClose()}>
              {t.connectionsCancel}
            </button>
            <button
              type="button"
              className="btn"
              disabled={save.isPending}
              onClick={() => {
                setError(null);
                const models = parseModelLines(modelRows.map((row) => row.value).join("\n"), kind);
                // 每个必填项在点击时一起检查；缺什么就在右下角一条提示里列全（5 秒淡出）。
                const missing: string[] = [];
                if (draft.name.trim().length === 0) {
                  missing.push(t.connectionsDraftReason_name_required);
                }
                // 必填与否取自输入声明，与服务端 assertRequiredInputs 同一口径。
                const missingKeys = missingRequiredInputKeys(declaredInputs, {
                  baseUrl: draft.baseUrl,
                  apiKey: draft.apiKey,
                });
                if (missingKeys.includes("baseUrl")) {
                  missing.push(t.connectionsDraftReason_base_url_required);
                }
                if (missingKeys.includes("apiKey")) {
                  missing.push(t.connectionsDraftReason_api_key_required);
                }
                if (models.length === 0) {
                  missing.push(t.connectionsDraftReason_model_required);
                }
                if (missing.length > 0) {
                  showValidationToast(missing.join(" "));
                  return;
                }
                const body = buildBody(models);
                if (!body) {
                  setError(t.connectionsDraftReason_capabilities_required);
                  return;
                }
                save.mutate(body);
              }}
            >
              {save.isPending ? t.connectionsSaving : t.connectionsSave}
            </button>
          </div>
        </div>
      </dialog>

      {/* 确认弹层渲染在抽屉容器内（同一层叠上下文），保证盖住抽屉本体而不是被遮罩压在下面。 */}
      {dialog}

      {/* 红色校验提示钉在视口右下、抽屉遮罩之上；CSS 动画先保持约 3.5s 再淡出，
          5s 内消失。 */}
      {toast && (
        <div className="pointer-events-none fixed right-4 bottom-4 z-[70]">
          <p
            key={toast.key}
            role="alert"
            className="validation-toast max-w-sm rounded-xl border border-status-danger-border bg-status-destructive px-4 py-3 text-13 text-destructive-fg shadow-menu"
          >
            {toast.message}
          </p>
        </div>
      )}
    </div>
  );
}

/** 给 D-009 分支验收测试用的转出口；验收测试直接驱动这些纯函数。 */
export { connectionKindsForDefinition };
export type { ConnectionsResponse };
