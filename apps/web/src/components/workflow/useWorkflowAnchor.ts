"use client";

/**
 * 项目工作流会话的客户端读写：导航锚点（「继续上次」）与每集轨道模式。
 *
 * 数据通道：本 hook → `api` → `/api/projects/[projectId]/workflow/session`（GET 读、PUT 写）→
 * 服务端 `lib/server/workflowGuide.ts` → `settings` 表里的一行。
 * 缓存/隔离键：`["workflowSession", projectId]`，`staleTime` 30 秒；写成功后用响应体改写这份缓存，
 * 不失效其他键。projectId 只出现在键与路径里，切项目会打到另一份缓存，旧项目的防抖写不会写到新项目。
 * 清理语义：卸载时清掉尚未触发的防抖计时器——没停手就离开页面的编辑会被丢掉，这是刻意的，
 * 服务端的锚点只用于「继续上次」，不值得为它补一次请求。
 * 边界：PUT 只改会话行，不创建任务、不动业务行；锚点版本写死为 `WORKFLOW_ANCHOR_VERSION`，
 * 版本不符的旧锚点由服务端按空会话处理。
 */
import { api } from "@/lib/api";
import {
  WORKFLOW_ANCHOR_VERSION,
  type WorkflowAnchor,
  WorkflowAnchorSchema,
  type WorkflowSession,
  type WorkflowTrackMode,
} from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

/** 锚点写入的防抖时长，单位 ms；连续滚动或连续切对象期间只发最后一次。 */
const WRITE_DEBOUNCE_MS = 800;
/** 会话响应：会话字段外加服务端现算的锚点标签与目标是否还在。 */
type WorkflowSessionResponse = WorkflowSession & {
  /** 锚点指向的对象是否还在；缺省表示服务端没判定（例如还没有锚点）。 */
  anchorTargetExists?: boolean;
  /** 锚点目标的可读标签；null 表示服务端给不出，界面自行退回「类型 · ID」。 */
  anchorDescription?: string | null;
};

/**
 * 读项目工作流会话，并给出带防抖的锚点写入与即时的轨道模式写入。
 *
 * 隔离：query key 与请求路径都按 `projectId`；会话数据一到就整份覆盖本地锚点与轨道模式，
 * 旧项目的未保存改动作废。
 * 返回里 `anchor` 与 `trackModeByEpisode` 是本地态（写得进、马上看得见），`isLoading` 只反映首次读会话，
 * `anchorTargetExists` 缺省 true、`anchorDescription` 缺省 null，含义是「服务端没给判定」而不是「不存在」。
 * `setAnchor` 合并 patch 后过 `WorkflowAnchorSchema`，校验不过返回 false 且不写；`clearAnchor` 显式传
 * null 让服务端清空；`setTrackMode` 不防抖，写失败只静默（本地保留乐观值，下次读会话时回退）。
 */
export function useWorkflowAnchor(projectId: string) {
  const queryClient = useQueryClient();
  const session = useQuery({
    queryKey: ["workflowSession", projectId],
    queryFn: () => api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`),
    staleTime: 30_000,
  });
  const [localAnchor, setLocalAnchor] = useState<WorkflowAnchor | null>(null);
  const [localTrackModes, setLocalTrackModes] = useState<Record<string, WorkflowTrackMode>>({});
  const timer = useRef<number | null>(null);
  const lastSaved = useRef<string>("");
  const save = useMutation({
    mutationFn: (anchor: WorkflowAnchor | null) =>
      api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`, {
        method: "PUT",
        json: { anchor },
      }),
    onSuccess: (next) => {
      lastSaved.current = JSON.stringify(next.anchor);
      queryClient.setQueryData(["workflowSession", projectId], next);
    },
  });

  // 服务端返回是权威：会话数据一变（首次读到或写入回包）就整份覆盖本地态，
  // 同时把 `lastSaved` 对齐成库里的值，避免刚同步完又触发一次写入。
  useEffect(() => {
    if (!session.data) return;
    setLocalAnchor(session.data.anchor ?? null);
    setLocalTrackModes(session.data.trackModeByEpisode ?? {});
    lastSaved.current = JSON.stringify(session.data.anchor ?? null);
  }, [session.data]);

  // 卸载时取消未触发的防抖写：计时器只存在于本组件生命周期内。
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  /**
   * 防抖写锚点：与「服务端已知值」相同就跳过，否则等停手 `WRITE_DEBOUNCE_MS` 再 PUT。
   *
   * 连续调用只保留最后一次，所以滚动过程中不会每个滚动事件打一次服务端。
   */
  const scheduleSave = useCallback(
    (anchor: WorkflowAnchor | null) => {
      const serialized = JSON.stringify(anchor);
      if (serialized === lastSaved.current) return;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        save.mutate(anchor);
      }, WRITE_DEBOUNCE_MS);
    },
    [save],
  );

  /**
   * 合并一处 patch 并排一次写入；校验不通过返回 false 且不改任何状态。
   *
   * 每次都补 `version` 与 `updatedAt`（本机时钟，epoch 毫秒）。服务端按 `updatedAt` 丢弃比库里更旧的
   * 锚点，所以本机时钟回拨时这次写入可能被判旧而丢掉。patch 里显式给了 `updatedAt` 就用它。
   * 状态没实际变化时返回原来的对象引用，不触发重渲染、也不排队写入。
   */
  const setAnchor = useCallback(
    (patch: Partial<WorkflowAnchor>) => {
      const current = localAnchor ?? {};
      const parsed = WorkflowAnchorSchema.safeParse({
        ...current,
        ...patch,
        version: WORKFLOW_ANCHOR_VERSION,
        updatedAt: patch.updatedAt ?? Date.now(),
      });
      if (!parsed.success) return false;
      const next = parsed.data;
      setLocalAnchor((previous) => {
        if (JSON.stringify(previous) === JSON.stringify(next)) return previous;
        return next;
      });
      scheduleSave(next);
      return true;
    },
    [localAnchor, scheduleSave],
  );

  /** 清空锚点：本地立即清（横幅马上消失），写入则照常走防抖。 */
  const clearAnchor = useCallback(() => {
    setLocalAnchor(null);
    scheduleSave(null);
  }, [scheduleSave]);

  /**
   * 改一集的轨道模式：先乐观更新本地，再立刻 PUT（不防抖，这是低频点击）。
   *
   * 服务端按键合并，只发这一集的键，其他集不受影响。写失败静默丢弃——本地仍显示用户选的值，
   * 下次读会话时被服务端的真实值覆盖。
   */
  const setTrackMode = useCallback(
    (episodeId: string, mode: WorkflowTrackMode) => {
      setLocalTrackModes((previous) => ({ ...previous, [episodeId]: mode }));
      api<WorkflowSessionResponse>(`/api/projects/${projectId}/workflow/session`, {
        method: "PUT",
        json: { trackModeByEpisode: { [episodeId]: mode } },
      })
        .then((next) => {
          setLocalTrackModes(next.trackModeByEpisode ?? {});
          queryClient.setQueryData(["workflowSession", projectId], next);
        })
        .catch(() => undefined);
    },
    [projectId, queryClient],
  );

  return {
    anchor: localAnchor,
    trackModeByEpisode: localTrackModes,
    anchorTargetExists: session.data?.anchorTargetExists ?? true,
    anchorDescription: session.data?.anchorDescription ?? null,
    isLoading: session.isLoading,
    isSaving: save.isPending,
    saveError: save.error,
    setAnchor,
    clearAnchor,
    setTrackMode,
  };
}
