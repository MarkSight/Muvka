"use client";

/**
 * 设置 → 角色与风格页签的 owner：展示项目创建时定下的题材与画风。
 *
 * 数据来源：共享的项目查询 `["project", projectId]`（`GET /api/projects/{id}`），与项目设置页共用一份缓存，
 * 本组件不另起请求。
 * 渲染状态：只有加载中（两个下拉停在空值）与有值两种；请求失败也按空值渲染，没有单独的错误界面。
 * 两个下拉都 `disabled`：锁定只是界面层的约定（项目设置页同样不给改），后端的 `PatchBody` 仍接受
 * `genre` 与 `artStyle`。
 * 响应式：双列网格不随视口折行；窄屏由 `SettingsModal` 把左侧导航改成横向。
 */

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
} from "@markartland/shared/projectOptions";
import { useQuery } from "@tanstack/react-query";

interface PersonaProject {
  id: string;
  /** 取值来自 `PROJECT_GENRE_OPTIONS`，按 `genre_<值>` 查字典。 */
  genre: string;
  /** 取值来自 `PROJECT_ART_STYLE_OPTIONS`，按 `artStyle_<值>` 查字典。 */
  artStyle: string;
}

/**
 * 设置 → 角色与风格：项目的创作身份（题材与画风）只读展示。
 *
 * 这两项原先嵌在「项目」设置页里只读展示，现在独立成页，让角色/风格类内容有固定去处
 * （完整的 `directorStyles` 编辑器是后续更大的改动，不在本组件范围）。
 */
export function PersonaSection({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: PersonaProject }>(`/api/projects/${projectId}`),
  });
  const genre = project.data?.project.genre ?? "";
  const artStyle = project.data?.project.artStyle ?? "";

  return (
    <div className="space-y-4">
      <h2 className="text-18 font-medium text-fg-heading">{t.personaSection}</h2>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label={t.genre}>
          <select className="input disabled:opacity-60" disabled value={genre}>
            {PROJECT_GENRE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`genre_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t.artStyle}>
          <select className="input disabled:opacity-60" disabled value={artStyle}>
            {PROJECT_ART_STYLE_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {t[`artStyle_${option}` as keyof typeof t]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="text-12 text-fg-subtle">{t.lockedAfterCreate}</p>
    </div>
  );
}

/**
 * 设置表单的一行：小标题加控件，只负责排版，不碰值。
 *
 * 标签用 `<span>` 渲染，没有 `htmlFor` 关联，读屏不会把它念给内部控件——控件需要自带
 * `aria-label` 或可见文案。
 */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="block space-y-1">
      <span className="text-12 text-fg-muted">{label}</span>
      {children}
    </div>
  );
}
