/** 未提交的实时预览与实际推理独立于保存正文，服务端和客户端共用这一投影。 */
export interface GenerationLiveStage {
  kind:
    | "source"
    | "plan"
    | "episodes"
    | "overview"
    | "plan_notes"
    | "plan_merge"
    | "plan_structure"
    | "plan_assignment"
    | "overview_notes"
    | "overview_merge";
  taskId?: string;
  saved?: number;
  attempt?: number;
  retryReason?: "context_limit" | "model_unavailable" | "generation_failed";
  position: number;
  total: number;
  episodes?: number[];
  state: "thinking" | "reading" | "writing" | "saving" | "retrying" | "splitting";
}

export interface GenerationLive {
  stage: GenerationLiveStage;
  preview: string;
  reasoning: string;
}

export type GenerationLiveEvent =
  | { type: "live_stage"; key: string; stage: GenerationLiveStage }
  | { type: "live_state"; key: string; state: GenerationLiveStage["state"] }
  | { type: "preview_delta"; key: string; delta: string }
  | { type: "preview_replace"; key: string; text: string }
  | { type: "reasoning_delta"; key: string; delta: string }
  | { type: "text_replace"; key: string; text: string };
