"use client";

/**
 * 「安装内置音效」入口：排一个 `sound_recipe_render` 任务，把全部内置配方渲染入库（已安装的由 worker 跳过）。
 *
 * 数据通道：`POST sound-library/install-recipes`（缺省 recipeIds = 全部）→ 任务队列；任务在跑时按钮显示
 * 「正在安装」并禁用，结束后失效素材库查询。最近一次安装任务失败时以白话回显原因。
 * 幂等：服务端对同项目未结束的渲染任务去重，按钮在途时本来也不可再点。
 */
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { soundLibraryQueryKey } from "@/lib/client/soundLibrary";
import { isActiveTask } from "@/lib/client/taskButtons";
import { useProjectTaskRows } from "@/lib/client/voiceLibrary";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";

export function SoundInstallButton({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const action = useServerAction();
  const tasks = useProjectTaskRows(projectId).filter((task) => task.type === "sound_recipe_render");
  const running = tasks.some(isActiveTask);
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) {
      queryClient.invalidateQueries({ queryKey: soundLibraryQueryKey(projectId) });
    }
    wasRunning.current = running;
  }, [running, projectId, queryClient]);
  const latest = [...tasks]
    .filter((task) => task.state === "failed" || task.state === "succeeded")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  const failure = latest?.state === "failed" ? (latest.failureReason ?? "") : null;

  async function install() {
    const done = await action.run(() =>
      submitAction(`/api/projects/${projectId}/sound-library/install-recipes`, {
        method: "POST",
        json: {},
      }),
    );
    if (done) invalidateTasksQuery(queryClient, projectId);
  }

  return (
    <div className="space-y-1">
      <button
        type="button"
        className="btn btn-outline"
        disabled={running || action.busy}
        onClick={install}
      >
        {(running || action.busy) && <Loader2 size={12} className="animate-spin" />}
        {running ? t.soundInstalling : t.soundInstallBuiltin}
      </button>
      {(failure !== null || action.failure) && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {action.failure
            ? actionFailureText(action.failure, t)
            : diagnosticReasonText(failure ?? "", t, { locale })}
        </p>
      )}
    </div>
  );
}
