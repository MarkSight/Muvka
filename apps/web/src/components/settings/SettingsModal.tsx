"use client";

/**
 * 统一设置入口：一个弹窗加左侧页签导航。
 *
 * 页签归属：项目绑定的设置（项目、角色与风格、记忆、用量）只在有 `projectId` 时出现；「自动化」、
 * 「API 连接」与「账户」对所有登录用户可见；系统级页签（模型服务、场景、技能路由、存储）与商务页签对非
 * 管理员整个不渲染（接口也会 403）。所选页签在当前上下文不可用时回落到「API 连接」，不会留下空白页。
 * 数据来源：各页签自己取数，本组件只持有身份与当前页签；模型选择只有一个全局事实来源（模型服务页签），
 * 这里不重复实现。
 * 无障碍边界：弹窗是原生 `<dialog>`，`useModalDialog` 是它的生命周期 owner——`showModal`/`close` 只由
 * 那个 hook 调用，焦点圈定、Esc、关闭后的焦点恢复都用原生行为，不自建替代实现；遮罩是一颗铺满的
 * `button`（带关闭的 `aria-label`）；页面滚动没有额外锁定，滚的是弹窗内的内容列。
 * 被 `apps/web/src/app/projectHomeSettings.test.ts` 与 `apps/web/src/app/resultVisualSystem.test.ts`
 * 按源码文本扫描：前者要求保留 `projectId ? "project" : "connections"`、`id: "project" as const`、
 * `id: "usage" as const` 与两处 `activeSection === … && projectId` 的写法；后者禁止本文件出现结果视觉层
 * 的类名。
 */

import { useModalDialog } from "@/components/useModalDialog";
import { api } from "@/lib/api";
import { useCurrentUser } from "@/lib/client/currentUser";
import type { SettingsSection } from "@/lib/client/openSettings";
import { isLocalEdition } from "@/lib/deployment";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import {
  DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
  PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY,
} from "@/lib/server/exportFilename";
import {
  DEFAULT_VIDEO_RATIO,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
  calculateVideoDimensions,
  normalizeResolution,
} from "@muvka/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Brain,
  FolderCog,
  HardDrive,
  KeyRound,
  Layers,
  Palette,
  Route,
  Server,
  Settings2,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { AutomationSection } from "./AutomationSection";
import { ClassifiedConnections } from "./ClassifiedConnections";
import { AccountSection, CommerceSection } from "./CommerceSection";
import { GeneralSection } from "./GeneralSection";
import { MemorySection } from "./MemorySection";
import { ModelPicker } from "./ModelPicker";
import { PersonaSection } from "./PersonaSection";
import { ScenariosSection } from "./ScenariosSection";
import { SkillRoutesSection } from "./SkillRoutesSection";
import { UsageSection } from "./UsageSection";
import { pickerValueToStoredTextModel, storedTextModelToPickerValue } from "./modelPickerState";

type Section = SettingsSection;

/**
 * 统一设置入口：弹窗加左侧页签导航。
 *
 * 项目绑定的设置放在「项目」下；模型选择（含子代理模型）只在管理员的「模型服务」页签里，全局只有
 * 一个事实来源。
 * 「API 连接」是所有登录用户共用的一个页签，作用域永远是个人连接，没有官方/个人开关。
 * 管理员专有的系统页签（模型服务、场景、技能路由、存储）对非管理员整个不渲染（接口也会 403）。
 * 宽度与滚动契约由 `SettingsVisualContract.test.tsx` 按 className 锁定：
 * `min(1040px, 100vw - 32px)` 与内容列的 `overflow-y-auto`；< 768px 时导航横置。
 */
export function SettingsModal({
  projectId,
  open,
  onClose,
  initialSection,
}: {
  projectId?: string;
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const { t, locale } = useI18n();
  const dialogRef = useModalDialog(open, onClose);
  const [section, setSection] = useState<Section>(
    initialSection ?? (projectId ? "project" : "connections"),
  );

  // 外部通过通道或 props 指定的 initialSection 在打开或变化时同步（D-1404）。
  useEffect(() => {
    if (open) {
      if (initialSection) {
        setSection(initialSection);
      } else {
        setSection(projectId ? "project" : "connections");
      }
    }
  }, [open, initialSection, projectId]);
  // 管理员判定读共享身份 owner（完整 DTO），不用弹窗本地的 `["me"]` 查询，也不把返回收窄成
  // `{id,name,locale,role}`。
  const me = useCurrentUser();
  // 早返回必须在所有 hook 之后：关着时 `dialog` 元素不存在，`showModal` 由 `useModalDialog` 在
  // open 变真、元素挂载后调用。不要在这条 return 之后再加 hook。
  if (!open) return null;
  const isAdmin = me.data?.user?.role === "admin";
  // 网络代理的入口口径（出站网络代理设计 D-911，产品决策 U-901）：本地 / 试用发行的已登录用户就是设备主人，
  // 服务器部署只给系统管理员；预览态不给。服务端守卫是 `requireNetworkSettingsManager`，这里只决定是否渲染。
  const user = me.data?.user;
  const canManageServerNetwork = Boolean(user) && !user?.preview && (isLocalEdition() || isAdmin);

  const sections: { id: Section; label: string; icon: typeof FolderCog }[] = [
    // 顺序即导航顺序；项目绑定项与管理员项按上下文整段拼进来。
    { id: "general", label: t.generalSection, icon: Settings2 },
    { id: "automation", label: t.automationSection, icon: Zap },
    ...(projectId ? [{ id: "project" as const, label: t.projectSettings, icon: FolderCog }] : []),
    ...(projectId ? [{ id: "persona" as const, label: t.personaSection, icon: Palette }] : []),
    ...(projectId ? [{ id: "memory" as const, label: t.memorySection, icon: Brain }] : []),
    { id: "connections", label: commerceText(locale, "apiConnections"), icon: KeyRound },
    { id: "account", label: commerceText(locale, "accountSection"), icon: Wallet },
    ...(isAdmin
      ? [
          {
            id: "commerce" as const,
            label: commerceText(locale, "commerceSection"),
            icon: BarChart3,
          },
        ]
      : []),
    ...(isAdmin
      ? [
          { id: "services" as const, label: t.modelServices, icon: Server },
          { id: "scenarios" as const, label: t.scenariosSection, icon: Layers },
          { id: "skillRoutes" as const, label: t.skillRoutesSection, icon: Route },
          { id: "storage" as const, label: t.storage, icon: HardDrive },
        ]
      : []),
    ...(projectId ? [{ id: "usage" as const, label: t.usage, icon: BarChart3 }] : []),
  ];
  // 角色或上下文变化后，之前选中的页签可能已经不在这份列表里（非管理员点过管理页签、
  // 从项目内打开再切到无项目上下文）；回落到「API 连接」而不是渲染空白。
  const activeSection = sections.some((item) => item.id === section) ? section : "connections";
  const groups = [
    { label: t.studioPreferences, ids: ["general", "connections", "account", "automation"] },
    { label: t.projectSettings, ids: ["project", "persona", "memory", "usage"] },
    {
      label: t.studioAdministration,
      ids: ["services", "scenarios", "skillRoutes", "storage", "commerce"],
    },
  ]
    .map(({ label, ids }) => ({ label, entries: sections.filter(({ id }) => ids.includes(id)) }))
    .filter(({ entries }) => entries.length > 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* 遮罩是一颗铺满的 button（用原生对话框时这里是 ::backdrop）：点击即关闭，键盘也能聚焦。 */}
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-modal)]"
        onClick={onClose}
        aria-label={t.close}
      />
      <dialog
        ref={dialogRef}
        className="studio-settings settings-workbench panel shadow-modal"
        aria-label={t.settings}
      >
        <header className="settings-workbench-head">
          <h2>{t.settings}</h2>
          <select
            className="input settings-mobile-select"
            aria-label={t.settings}
            value={activeSection}
            onChange={(event) => setSection(event.target.value as Section)}
          >
            {groups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.entries.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <button type="button" className="settings-close" onClick={onClose} aria-label={t.close}>
            <X size={19} aria-hidden="true" />
          </button>
        </header>
        <nav className="settings-workbench-nav" aria-label={t.settings}>
          {groups.map((group) => (
            <section key={group.label}>
              <h3 className="studio-nav-label">{group.label}</h3>
              {group.entries.map(({ id, label, icon: Icon }) => (
                <button
                  type="button"
                  key={id}
                  aria-current={activeSection === id ? "true" : undefined}
                  className="stage-filter-choice"
                  onClick={() => setSection(id)}
                >
                  <Icon size={16} aria-hidden="true" />
                  {label}
                </button>
              ))}
            </section>
          ))}
        </nav>
        <div className="settings-workbench-content">
          {activeSection === "general" && <GeneralSection serverNetwork={canManageServerNetwork} />}
          {activeSection === "automation" && <AutomationSection />}
          {activeSection === "project" && projectId && <ProjectSection projectId={projectId} />}
          {activeSection === "persona" && projectId && <PersonaSection projectId={projectId} />}
          {activeSection === "memory" && projectId && <MemorySection projectId={projectId} />}
          {activeSection === "connections" && <ConnectionsSection />}
          {activeSection === "services" && isAdmin && <ServicesSection />}
          {activeSection === "scenarios" && isAdmin && <ScenariosSection />}
          {activeSection === "skillRoutes" && isAdmin && <SkillRoutesSection />}
          {activeSection === "storage" && isAdmin && <StorageSection />}
          {activeSection === "commerce" && isAdmin && <CommerceSection />}
          {activeSection === "account" && <AccountSection />}
          {activeSection === "usage" && projectId && <UsageSection projectId={projectId} />}
        </div>
      </dialog>
    </div>
  );
}

// ── 项目（项目绑定的漫剧设置） ────────────────────────────────────────────────

interface Project {
  id: string;
  name: string;
  intro: string;
  /** 场景/项目类型：`comic_drama` | `game_promo` | `ad_series`；`game_promo` 多出导出模板与技能入口。 */
  projectType: string;
  genre: string;
  artStyle: string;
  /** 集数；界面只读（创建时定下）。 */
  episodeCount: number;
  /** 单集时长，单位秒；界面只读。 */
  episodeDurationSec: number;
  /** 画幅，取值来自 `VIDEO_RATIO_OPTIONS`（如 `16:9`、`9:16`）；界面只读。 */
  videoRatio: string;
  /** 分辨率档位，经 `normalizeResolution` 归一后展示。 */
  imageQuality: string;
}

/**
 * 项目页签：改名与改简介，其余字段只读展示。
 *
 * 保存走 `PATCH /api/projects/{id}`，只提交 `name` 与 `intro`；角色与风格、集数、时长、画幅、分辨率都由
 * 创建时定下，本页只显示。`game_promo` 项目多一个导出文件名模板输入框，它存在 localStorage（键按项目
 * 分开），保存成功时才写入。
 */
function ProjectSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Partial<Project>>({});
  const [exportFilenameTemplate, setExportFilenameTemplate] = useState(
    DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
  );
  const exportTemplateStorageKey = `${PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY}:${projectId}`;

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: Project }>(`/api/projects/${projectId}`),
  });
  // 服务端数据到达后灌进本地表单；之后用户编辑不再被覆盖（依赖是 data 本身）。
  useEffect(() => {
    if (project.data) setForm(project.data.project);
  }, [project.data]);
  // 导出模板只存在浏览器本地（键按项目分开），挂载与切项目时重新读一次。
  useEffect(() => {
    const stored = window.localStorage.getItem(exportTemplateStorageKey);
    setExportFilenameTemplate(stored || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE);
  }, [exportTemplateStorageKey]);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}`, {
        method: "PATCH",
        json: {
          name: form.name,
          intro: form.intro,
        },
      }),
    onSuccess: () => {
      // 模板只在项目类型是 game_promo 时落盘；保存失败时保持旧值，不做乐观写入。
      if (form.projectType === "game_promo") {
        window.localStorage.setItem(
          exportTemplateStorageKey,
          exportFilenameTemplate.trim() || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE,
        );
      }
      return queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveProjectSettings;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-project-save" });
    },
  });

  function set<K extends keyof Project>(key: K, value: Project[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  return (
    <div className="space-y-4">
      <h2 className="text-18 font-medium text-fg-heading">{t.projectSettings}</h2>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label={t.projectName}>
          <input
            className="input"
            value={form.name ?? ""}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field label={t.projectIntro}>
          <textarea
            className="input min-h-24 resize-y"
            value={form.intro ?? ""}
            onChange={(e) => set("intro", e.target.value)}
          />
        </Field>
        <Field label={t.episodeCount}>
          <div className="flex gap-2">
            <input
              className="input disabled:opacity-60"
              type="number"
              min={1}
              disabled
              value={form.episodeCount ?? 60}
            />
          </div>
        </Field>
        <Field label={t.episodeDurationSec}>
          <div className="flex gap-2">
            <input
              className="input disabled:opacity-60"
              type="number"
              min={15}
              disabled
              value={form.episodeDurationSec ?? 90}
            />
          </div>
        </Field>
        <Field label={t.videoRatio}>
          <div className="flex gap-2">
            <select
              className="input disabled:opacity-60"
              disabled
              value={form.videoRatio ?? DEFAULT_VIDEO_RATIO}
            >
              {VIDEO_RATIO_OPTIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
        </Field>
        <Field label={t.resolution}>
          <div className="flex gap-2">
            <select
              className="input disabled:opacity-60"
              disabled
              value={normalizeResolution(form.imageQuality)}
            >
              {RESOLUTION_OPTIONS.map((q) => (
                <option key={q} value={q}>
                  {q}
                </option>
              ))}
            </select>
          </div>
        </Field>
        {form.projectType === "game_promo" && (
          <div className="col-span-2">
            <Field label={t.settingsExportFilenameTemplate}>
              <input
                className="input w-full font-mono text-12"
                aria-label={t.settingsExportFilenameTemplate}
                value={exportFilenameTemplate}
                placeholder={DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE}
                onChange={(e) => setExportFilenameTemplate(e.target.value)}
              />
              <p className="mt-1 text-12 text-fg-subtle">
                {t.settingsExportFilenameHint.replace("{gameName}", "{gameName}")}
              </p>
            </Field>
          </div>
        )}
      </div>
      <p className="text-12 text-fg-subtle">
        {t.lockedAfterCreate} {t.outputSize}: {formatDimensions(form.videoRatio, form.imageQuality)}
      </p>
      <p className="text-12 text-fg-subtle">{t.projectModelsMovedHint}</p>

      {form.projectType === "game_promo" && (
        <Link className="btn-ghost inline-flex" href={`/p/${projectId}/skills`}>
          {t.skills}
        </Link>
      )}

      <button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>
        {t.save}
      </button>
    </div>
  );
}

// ── 模型连接（全局） ────────────────────────────────────────────────────────

/**
 * 「API 连接」页签：渲染分类视图，本身不做业务。
 *
 * 只有一个作用域——每个人都管自己的个人连接，没有官方/个人切换（连接分类视图是连接界面的 owner）。
 */
function ConnectionsSection() {
  return <ClassifiedConnections />;
}

// ── 模型服务（全局默认绑定） ──────────────────────────────────────────────────

interface Binding {
  /** 模型类别：text | image | video | tts | transcription。 */
  kind: string;
  /** 绑定槽位；这里是全局默认，固定 `default`。 */
  slot: string;
  providerId: string;
  modelName: string;
}

interface AgentSettings {
  /** 子代理模型；null 表示跟随主模型选择（未单独指定）。 */
  subagentModel: string | null;
  /** 上下文压缩阈值，单位 token（默认 80000）。 */
  compressionThreshold: number;
  /** 压缩时保留的最近消息数。 */
  keepRecent: number;
  /** 空闲多久后触发压缩，单位 ms。 */
  idleAfterMs: number;
  /** 单轮最多工具调用次数。 */
  maxToolRounds: number;
}

/**
 * 「模型服务」页签：四个类别的全局默认绑定、子代理模型与合成器（ffmpeg）状态。
 *
 * 绑定改动逐条 PUT，成功后失效 `["bindings"]`；子代理模型走 agent 设置接口的局部 PUT（服务端合并，
 * 编排参数保持原值）。子代理模型是这里唯一的第二个模型旋钮，放在同一页是为了模型选择只有一处。
 */
function ServicesSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const ffmpeg = useQuery({
    queryKey: ["ffmpeg-runtime"],
    queryFn: () =>
      api<{ available: boolean; version?: string; code?: string }>("/api/settings/ffmpeg"),
  });
  const bindings = useQuery({
    queryKey: ["bindings"],
    queryFn: () => api<{ bindings: Binding[] }>("/api/settings/bindings"),
  });
  const save = useMutation({
    mutationFn: (body: Binding) => api("/api/settings/bindings", { method: "PUT", json: body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["bindings"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveBinding;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-binding-save" });
    },
  });

  // 子代理模型是仅有的第二个模型旋钮；放在这一页是为了所有模型选择只在一个地方。
  // 通过 agent 设置接口持久化：局部 PUT，服务端合并，编排参数保持原值。
  const agentSettings = useQuery({
    queryKey: ["agent-settings"],
    queryFn: () => api<{ settings: AgentSettings }>("/api/settings/agent"),
  });
  const saveSubagent = useMutation({
    mutationFn: (subagentModel: string | null) =>
      api("/api/settings/agent", { method: "PUT", json: { subagentModel } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["agent-settings"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveSubAgentModel;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-subagent-save" });
    },
  });

  const kinds = [
    { kind: "text" as const, label: t.slot_text },
    { kind: "image" as const, label: t.slot_image },
    { kind: "video" as const, label: t.slot_video },
    { kind: "tts" as const, label: t.slot_tts },
    { kind: "transcription" as const, label: t.slot_transcription },
  ];

  return (
    <div className="space-y-3">
      <h2 className="text-18 font-medium text-fg-heading">{t.modelServices}</h2>
      <p className="text-12 text-fg-subtle">{t.modelServicesHint}</p>
      <div className="space-y-2">
        {kinds.map(({ kind, label }) => {
          const current = bindings.data?.bindings.find(
            (b) => b.kind === kind && b.slot === "default",
          );
          return (
            <div key={kind} className="flex items-center gap-3">
              <span className="w-28 shrink-0 text-12 text-fg-muted">{label}</span>
              <div className="flex-1">
                <ModelPicker
                  kind={kind}
                  value={
                    current
                      ? { providerId: current.providerId, modelName: current.modelName }
                      : null
                  }
                  onChange={(next) =>
                    save.mutate({
                      kind,
                      slot: "default",
                      providerId: next.providerId,
                      modelName: next.modelName,
                    })
                  }
                />
              </div>
            </div>
          );
        })}
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-12 text-fg-muted">{t.subagentModel}</span>
          <div className="flex-1">
            <ModelPicker
              kind="text"
              value={storedTextModelToPickerValue(agentSettings.data?.settings.subagentModel)}
              onChange={(next) => saveSubagent.mutate(pickerValueToStoredTextModel(next))}
            />
          </div>
        </div>
      </div>
      <p className="text-12 text-fg-subtle">{t.subagentModelHint}</p>
      <div className="rounded-xl border border-line bg-surface/40 p-3 text-12">
        <div className="flex items-center justify-between gap-3">
          <span className="text-fg-muted">{t.compositorStatus}</span>
          <span
            className={ffmpeg.data?.available ? "text-status-success-fg" : "text-status-warning-fg"}
          >
            {ffmpeg.data?.available
              ? `${t.compositorAvailable} · ${ffmpeg.data.version}`
              : t.compositorUnavailable}
          </span>
        </div>
        {!ffmpeg.data?.available && (
          <p className="mt-1 text-fg-subtle">{t.compositorInstallHint}</p>
        )}
      </div>
    </div>
  );
}

// ── 存储（生成媒体的本地对象存储） ──────────────────────────────────────────

interface StorageStats {
  /** 当前生效的 Data Root，宿主文件系统路径。 */
  root: string;
  /** 内置默认目录，供界面占位与「恢复默认」参照；不等于当前生效值（环境变量优先）。 */
  default: string;
  /** 各分类目录的占用；`bytes` 单位是字节（符号链接不计入）。 */
  categories: { category: string; files: number; bytes: number }[];
}

/** 字节数转人类可读：1024 进制（不是 SI 的 1000），最多一位小数，≥10 的值取整。 */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

/**
 * 「存储」页签：改 Data Root 与按分类清空生成媒体。
 *
 * 保存只把新目录写进引导配置，不搬既有文件；生效值由 `packages/db/src/dataRoot.ts` 决定，
 * 环境变量优先，所以写完当前生效目录未必立刻变化。
 * 清空是破坏性操作，先弹 `ConfirmDialog` 确认；成功后同时失效占用统计与资产列表。
 */
function StorageSection() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [root, setRoot] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);

  const data = useQuery({
    queryKey: ["storage"],
    queryFn: () => api<StorageStats>("/api/settings/storage"),
  });

  const saveRoot = useMutation({
    mutationFn: (value: string) =>
      api("/api/settings/storage", { method: "PUT", json: { root: value } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["storage"] }),
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToSaveStorageRoot;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-storage-root" });
    },
  });

  const clear = useMutation({
    mutationFn: (category: string) =>
      api("/api/settings/storage/clear", { method: "POST", json: { category } }),
    onSuccess: () => {
      setConfirm(null);
      queryClient.invalidateQueries({ queryKey: ["storage"] });
      queryClient.invalidateQueries({ queryKey: ["assets"] });
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToClearStorage;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "settings-storage-clear" });
    },
  });

  const catLabel = (c: string) => (t as Record<string, string>)[`cat_${c}`] ?? c;
  const rootValue = root ?? data.data?.root ?? "";

  return (
    <div className="space-y-4">
      <h2 className="text-18 font-medium text-fg-heading">{t.storage}</h2>

      <Field label={t.storageRoot}>
        <div className="flex gap-2">
          <input
            className="input flex-1 font-mono text-12"
            value={rootValue}
            placeholder={data.data?.default}
            onChange={(e) => setRoot(e.target.value)}
          />
          <button
            type="button"
            className="btn"
            disabled={saveRoot.isPending || rootValue.trim() === ""}
            onClick={() => saveRoot.mutate(rootValue)}
          >
            {t.save}
          </button>
        </div>
        <p className="text-12 text-fg-subtle">
          {t.storageRootHint} <span className="font-mono">{data.data?.default}</span>
        </p>
      </Field>

      <div className="divide-y divide-line rounded-xl border border-line">
        {(data.data?.categories ?? []).map((c) => (
          <div key={c.category} className="flex items-center gap-3 px-3 py-2 text-13">
            <span className="w-32 shrink-0 font-medium text-fg">{catLabel(c.category)}</span>
            <span className="flex-1 text-12 text-fg-subtle">
              {c.files} {t.files} · {formatBytes(c.bytes)}
            </span>
            <button
              type="button"
              className="btn-ghost btn-xs text-status-danger-fg disabled:opacity-40"
              disabled={c.files === 0 || clear.isPending}
              onClick={() => setConfirm(c.category)}
            >
              {t.clear}
            </button>
          </div>
        ))}
      </div>

      {confirm && (
        <ConfirmDialog
          title={t.clearConfirmTitle}
          body={`${t.clearConfirmBody} "${catLabel(confirm)}"`}
          confirmLabel={t.clear}
          pending={clear.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => clear.mutate(confirm)}
        />
      )}
    </div>
  );
}

/**
 * 破坏性操作（清空存储）用的居中确认框。
 *
 * `z-[60]` 是刻意的：要盖在设置弹窗（`z-50`）之上。它不是原生 `dialog`，没有 Esc 关闭与焦点圈定，
 * 只用于设置页内的确认——需要完整的模态语义时应改用 `useModalDialog`。
 */
function ConfirmDialog({
  title,
  body,
  confirmLabel,
  pending,
  onCancel,
  onConfirm,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-modal)]"
        onClick={onCancel}
        aria-label={t.cancel}
      />
      <div className="panel relative z-10 w-80 space-y-3 p-4">
        <h3 className="text-14 font-medium text-fg-heading">{title}</h3>
        <p className="text-12 text-fg-muted">{body}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost btn-xs" onClick={onCancel}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-xs"
            disabled={pending}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 设置表单的一行：小标题加控件，只负责排版；标签是 `<span>`，没有 `htmlFor` 关联。 */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="block space-y-1">
      <span className="text-12 text-fg-muted">{label}</span>
      {children}
    </div>
  );
}

/** 画幅与分辨率档位换算成输出像素尺寸；口径由共享的 `calculateVideoDimensions` 决定。 */
function formatDimensions(ratio: string | undefined, resolution: string | undefined): string {
  const dimensions = calculateVideoDimensions(ratio, resolution);
  return `${dimensions.width} x ${dimensions.height}`;
}
