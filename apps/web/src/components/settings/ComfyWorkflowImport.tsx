"use client";

/**
 * ComfyUI 连接卡片里的「导入工作流」入口：选一个 API 格式的 workflow JSON，POST 到既有的
 * `/api/comfy-files`（系统管理员权限沿用，非管理员会得到 403，这里只显示失败提示）。
 *
 * 数据通道：本地文件 → 本组件读文本 → `POST /api/comfy-files {name, kind, json}`；服务端内容寻址、
 * 幂等，并在后台适配。类别取当前类别页签（image 或 video），名字取文件名去掉 `.json`。
 * 边界：不校验工作流内容（合法性交给服务端与适配），不读取服务器已有行；内置 studio 工作流在
 * 启用连接时已自动登记，这里只服务用户自带的工作流。
 */

import { api } from "@/lib/api";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";

type ImportState =
  | { state: "idle" }
  | { state: "importing" }
  | { state: "done"; name: string }
  | { state: "failed" };

export function ComfyWorkflowImport({ kind }: { kind: "image" | "video" }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<ImportState>({ state: "idle" });

  async function importFile(file: File) {
    setStatus({ state: "importing" });
    try {
      const json = await file.text();
      const name = file.name.replace(/\.json$/i, "") || file.name;
      await api("/api/comfy-files", { method: "POST", json: { name, kind, json } });
      setStatus({ state: "done", name });
    } catch {
      setStatus({ state: "failed" });
    }
  }

  return (
    <div className="space-y-1">
      <label className="btn-ghost btn-sm inline-flex cursor-pointer items-center">
        <span>{t.connectionsImportWorkflow}</span>
        <input
          type="file"
          accept=".json,application/json"
          className="sr-only"
          disabled={status.state === "importing"}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // 清空 value，让同一个文件失败后可以再次选择。
            event.target.value = "";
            if (file) void importFile(file);
          }}
        />
      </label>
      <p className="text-12 text-fg-subtle">{t.connectionsImportWorkflowHint}</p>
      {status.state === "done" && (
        <output className="block text-12 text-status-success-fg">
          {interpolateMessage(t.connectionsImportWorkflowDone, { name: status.name })}
        </output>
      )}
      {status.state === "failed" && (
        <p className="text-12 text-status-danger-fg">{t.connectionsImportWorkflowFailed}</p>
      )}
    </div>
  );
}
