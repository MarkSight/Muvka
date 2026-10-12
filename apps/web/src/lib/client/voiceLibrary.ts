/**
 * 音色库的客户端读模型：音色列表查询、任务状态判定、草稿候选归属，以及 TTS 模型目录。
 *
 * 数据通道：`GET /api/projects/:id/voice-profiles`（音色、锚点路径、绑定角色、锁定、候选）+ 任务队列
 * （`tasksQueryKey`）→ 本模块 → 角色音色卡 / 旁白设置 / 制作页清单。写操作在各组件里经
 * `serverActions.submitAction` 发出，成功后失效这里的查询键。
 * 边界：只读与纯判定；音色唯一、锁定、就绪等业务规则都在服务端 owner 里，这里不重复判断，只按服务端返回的
 * 状态决定呈现哪些按钮。
 * 草稿归属：列表视图给每条草稿音色带 `assetId`（为哪个角色设计 / 上传的），按它归组。
 * 不变量：任务在跑时每 2 秒刷新音色列表，任务结束再刷新一次，用户不需要手动刷新就能看到候选。
 */
import { api } from "@/lib/api";
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { type TaskLike, isActiveTask } from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import type { Dict } from "@/lib/i18n/dictionaries";
import type { VoiceProfileConsent, VoiceProfileQa } from "@markartland/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

/** 一条待选锚点 / 试听候选（路由 `voice-profiles` 的 `candidates[]`）。 */
export interface VoiceCandidateView {
  id: string;
  kind: "anchor" | "audition";
  /** Data Root 相对引用；失败候选可为 null。 */
  filePath: string | null;
  state: string;
  /** 失败时以稳定码开头的原因，如 `voice_anchor_clipped: …`。 */
  errorReason: string | null;
  language: string;
  qa: VoiceProfileQa | null;
  createdAt: number;
}

/** 一条音色（路由 `voice-profiles` 的 `profiles[]`）。 */
export interface VoiceProfileView {
  id: string;
  projectId: string;
  name: string;
  sourceKind: "preset" | "designed" | "uploaded";
  state: "draft" | "ready" | "retired";
  anchorMediaVersionId: string | null;
  anchorTranscript: string;
  language: string;
  gender: string;
  ageHint: string;
  styleHint: string;
  designInstructions: string | null;
  sourceTtsModel: string | null;
  sourceVoiceId: string | null;
  consent: VoiceProfileConsent;
  qa: VoiceProfileQa | null;
  createdAt: number;
  updatedAt: number;
  /** 锚点音频的 Data Root 相对引用；草稿或预设未出锚点时为 null。 */
  anchorPath: string | null;
  /** 绑定了这条音色的角色资产 id；没人用时为 null。 */
  boundAssetId: string | null;
  locked: boolean;
  isNarrator: boolean;
  /** 草稿音色是为哪个角色资产设计 / 上传的；非草稿或无归属为 null。 */
  assetId: string | null;
  candidates: VoiceCandidateView[];
}

export interface VoiceLibraryData {
  profiles: VoiceProfileView[];
  narratorVoiceProfileId: string | null;
}

export const voiceProfilesQueryKey = (projectId: string) => ["voice-profiles", projectId] as const;

/** 属于音色流程的任务类型；其余任务不参与角色音色卡的状态。 */
const VOICE_TASK_TYPES: ReadonlySet<string> = new Set([
  "voice_design",
  "voice_clone_prepare",
  "voice_binding",
]);

/** 某角色名下的音色任务（按关联角色资产筛）。 */
export function voiceTasksForAsset(tasks: readonly TaskLike[], assetId: string): TaskLike[] {
  return tasks.filter(
    (task) =>
      VOICE_TASK_TYPES.has(task.type) &&
      task.relatedObject?.kind === "asset" &&
      task.relatedObject.id === assetId,
  );
}

/** 该角色是否有音色任务在跑（设计 / 克隆准备 / 自动匹配）。 */
export function voiceTaskActive(tasks: readonly TaskLike[], assetId: string): boolean {
  return voiceTasksForAsset(tasks, assetId).some(isActiveTask);
}

/**
 * 该角色最新一条终态音色任务的失败原因；最新一条是成功（或没有任务）返回 null——
 * 较新的成功会清掉旧失败，不能一直挂着旧错误。
 */
export function latestVoiceTaskFailure(tasks: readonly TaskLike[], assetId: string): string | null {
  const latest = voiceTasksForAsset(tasks, assetId)
    .filter((task) => task.state === "failed" || task.state === "succeeded")
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
  return latest?.state === "failed" ? (latest.failureReason ?? "") : null;
}

/** 当前绑定在该角色上的音色；没有返回 null。 */
export function boundProfileOf(
  profiles: readonly VoiceProfileView[],
  assetId: string,
): VoiceProfileView | null {
  return (
    profiles.find((profile) => profile.boundAssetId === assetId && profile.state !== "retired") ??
    null
  );
}

/** 按 `assetId` 把草稿音色归到角色上，旧的先于新的。 */
export function draftsForCharacter(
  profiles: readonly VoiceProfileView[],
  assetId: string,
): VoiceProfileView[] {
  return profiles
    .filter((profile) => profile.state === "draft" && profile.assetId === assetId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** 草稿能否被选定：至少有一条成功的锚点候选（质检不合格的候选记为失败，不允许选定）。 */
export function canConfirmDraft(profile: VoiceProfileView): boolean {
  return profile.candidates.some(
    (candidate) => candidate.kind === "anchor" && candidate.state === "succeeded",
  );
}

/** 失败候选的白话原因：稳定码翻成当前语言，认不出的原因回退通用文案。 */
export function candidateFailureText(reason: string | null, t: Dict, locale: string): string {
  return diagnosticReasonText(reason ?? "", t, { locale });
}

// ── 查询 ────────────────────────────────────────────────────────────────

/** 项目任务队列（与各页面共用同一个 key）；有活动任务时 1.5 秒刷新一次。 */
export function useProjectTaskRows(projectId: string): TaskLike[] {
  const query = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  return query.data?.tasks ?? [];
}

/**
 * 项目音色库；音色任务在跑时轮询，任务结束时再补一次刷新（轮询停止前最后一次结果可能还是旧的）。
 */
export function useVoiceProfiles(projectId: string) {
  const queryClient = useQueryClient();
  const tasks = useProjectTaskRows(projectId);
  const voiceRunning = tasks.some((task) => VOICE_TASK_TYPES.has(task.type) && isActiveTask(task));
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !voiceRunning) {
      queryClient.invalidateQueries({ queryKey: voiceProfilesQueryKey(projectId) });
    }
    wasRunning.current = voiceRunning;
  }, [voiceRunning, projectId, queryClient]);
  const query = useQuery({
    queryKey: voiceProfilesQueryKey(projectId),
    queryFn: () => api<VoiceLibraryData>(`/api/projects/${projectId}/voice-profiles`),
    refetchInterval: voiceRunning ? 2000 : false,
  });
  return { ...query, tasks };
}

/** TTS 模型目录的一项（`/api/me/catalog?kind=tts`）。 */
export interface TtsModelOption {
  providerId: string;
  modelName: string;
  name: string;
  /** 模型声明的音色模式；设计只列含 `design` 的，克隆只列含 `reference_clone` 的。 */
  voiceModes: Array<"preset" | "design" | "reference_clone">;
}

/** 提交给音色路由的模型引用：`providerId::modelName`。 */
export function ttsModelRef(model: Pick<TtsModelOption, "providerId" | "modelName">): string {
  return `${model.providerId}::${model.modelName}`;
}

/**
 * 当前用户可用且支持指定音色模式的 TTS 模型；目录没声明 `voiceModes` 的按不支持处理。
 * 模型与模式不符时服务端仍会以 `tts_mode_unsupported` 兜底拒绝。
 */
export function useTtsModels(mode: "design" | "reference_clone") {
  return useQuery({
    queryKey: ["catalog", "tts"],
    queryFn: () => api<{ models: TtsModelOption[] }>("/api/me/catalog?kind=tts"),
    select: (data) => data.models.filter((model) => model.voiceModes?.includes(mode)),
  });
}
