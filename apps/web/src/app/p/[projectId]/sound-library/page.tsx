"use client";

import { PageToolbar } from "@/components/shell/PageToolbar";
/**
 * 项目音效库页（D-422，§11A 按项目独立）：环境声 / 音效 / 配乐的列表、上传与删除。
 *
 * 数据通道：内容全部由 `SoundLibraryPanel` 取数与写入（`GET sound-library`、`POST sound-library/upload`、
 * `DELETE sound-library/:entryId`）；本页只负责路由参数与页面壳。场景床 / 配乐的选择在制作页「音频」页签。
 * 入口：制作页「音频」页签里的链接；音效库是项目内资源，不进侧栏主导航。
 */
import { SoundLibraryPanel } from "@/components/sound/SoundLibraryPanel";
import { useI18n } from "@/lib/i18n/provider";
import { useParams } from "next/navigation";

export default function SoundLibraryPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  return (
    <div className="space-y-4">
      <PageToolbar title={t.soundLibraryTitle} bleed />
      <SoundLibraryPanel projectId={projectId} />
    </div>
  );
}
