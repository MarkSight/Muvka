/**
 * 诊断码到三语白话的统一映射：服务端返回稳定机器码（可带数值参数），客户端在这里翻译成当前语言的一句话。
 *
 * 数据通道：任务提交失败（`taskSubmission.failureMessage` / `taskSubmissionErrorMessage`）、连续性面板
 * （`visualContinuityPresentation.humanCodeText`）、资产卡 / 候选条 / 任务页的失败原因 → 本模块 → 字典 `t`。
 * 边界：只翻译，不判定也不改写服务端码；服务端不再把中文 message 当展示文案，所以本模块也不信任
 * 含 CJK 字符的 message——它们在 en 界面里不可读，宁可回退到通用「生成失败」。
 * 不变量：无词条的码永远不原样展示（回退 `mediaGenerationFailed`，字典缺它时再退 `operationFailed`）。
 * 登记义务：新抛的诊断码必须同时登记本表与三语字典；用户可见的码不许留在未登记状态，只有「只作工具
 * 返回值、不进界面」的码才允许带理由与证据豁免。裁决由 `lib/server/diagnosticCodeRegistry.test.ts`
 * 按声明的码位扫描执行——它是这条义务的机械门，不是文档约定。
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";

/** 服务端随码返回的数值参数；缺省时用不带数字的通用句。 */
export interface DiagnosticParams {
  referenceCount?: number;
  max?: number;
  /** 模型一次能容纳的窗口（token）；容量拒绝的白话据此说明「放不进多少」。 */
  window?: string;
  /** provider 报告的输入量（token）；与窗口一起写进容量拒绝的白话。 */
  input?: string;
  /** 当前界面语言；传了才会对「未登记码 + 与界面语种不符的原文」做通用文案兜底。 */
  locale?: string;
  /** 失败原因全文；码的白话随细节分叉时（如容量不足）据此挑词条，不传则用通用句。 */
  detail?: string;
}

/**
 * 一个码对应的字典 key：`key` 为通用句，`countKey` 为带 `{count}` / `{max}` 的句子。
 */
interface DiagnosticEntry {
  key: string;
  countKey?: string;
  /** 细节命中 `pattern` 时改用 `key` 的词条（服务端码不变，只靠细节区分成因）。 */
  detailVariants?: ReadonlyArray<{ pattern: RegExp; key: string }>;
  /**
   * 任务中心在失败原因里写的重试计数（`will retry (N/M)` / `will not retry (N/M)`）：
   * 命中时改用带次数的词条，占位符 `{attempt}`（第几次自动重提）与 `{max}`（预算上限）。
   */
  retryKeys?: { retrying: string; exhausted: string };
  /** 码后缀是 `路径(约束),路径…` 时，在白话后追加本地化的字段与约束。 */
  fieldDetail?: boolean;
  /**
   * 词条模板需要的数值改成取自 reason 文本时用的抽取器；返回的占位符与 `DiagnosticParams` 同名键合并
   * （显式传入的 params 优先，测试与旧调用因此不受影响）。
   */
  numberParams?: (reason: string) => Record<string, string>;
}

/** 从 provider/任务中心原文里抽出 `{ window, input }`：容量的两个数字只存在于原文中。 */
function capacityNumbers(reason: string): Record<string, string> {
  const match = /(\d+)-token context window[\s\S]*?at least (\d+) input tokens/.exec(reason);
  if (!match?.[1] || !match[2]) return {};
  return { window: match[1], input: match[2] };
}

/** 已登记的诊断码；既复用连续性面板与提交失败已有的字典 key，也承载本节点新增的词条。 */
const DIAGNOSTIC_ENTRIES: Record<string, DiagnosticEntry> = {
  // 书稿 / 文档导入（D-606）：预览路由与 Agent 附件抽取共用的稳定码。
  document_format_unsupported: { key: "diagnosticCode_document_format_unsupported" },
  document_too_large: { key: "diagnosticCode_document_too_large" },
  document_empty: { key: "diagnosticCode_document_empty" },
  document_encoding_unknown: { key: "diagnosticCode_document_encoding_unknown" },
  document_encoding_mismatch: { key: "diagnosticCode_document_encoding_mismatch" },
  document_no_text_layer: { key: "diagnosticCode_document_no_text_layer" },
  document_encrypted: { key: "diagnosticCode_document_encrypted" },
  replace_too_many_matches: { key: "diagnosticCode_replace_too_many_matches" },
  replace_noop: { key: "diagnosticCode_replace_noop" },
  replace_source_changed: { key: "diagnosticCode_replace_source_changed" },
  replace_targets_busy: { key: "diagnosticCode_replace_targets_busy" },
  replace_target_blocked: { key: "diagnosticCode_replace_target_blocked" },
  replace_no_selection: { key: "diagnosticCode_replace_no_selection" },
  replace_target_rejected: { key: "diagnosticCode_replace_target_rejected" },
  replace_batch_too_large: { key: "diagnosticCode_replace_batch_too_large" },
  replace_undo_conflict: { key: "diagnosticCode_replace_undo_conflict" },
  replace_already_undone: { key: "diagnosticCode_replace_already_undone" },
  document_page_limit: { key: "diagnosticCode_document_page_limit" },
  document_parse_timeout: { key: "diagnosticCode_document_parse_timeout" },
  document_parse_failed: { key: "diagnosticCode_document_parse_failed" },
  document_archive_invalid: { key: "diagnosticCode_document_archive_invalid" },
  document_archive_limit: { key: "diagnosticCode_document_archive_limit" },
  archive_invalid: { key: "diagnosticCode_archive_invalid" },
  archive_format_unsupported: { key: "diagnosticCode_archive_format_unsupported" },
  archive_schema_newer: { key: "diagnosticCode_archive_schema_newer" },
  archive_media_corrupt: { key: "diagnosticCode_archive_media_corrupt" },
  archive_session_copy_failed: { key: "diagnosticCode_archive_session_copy_failed" },
  clone_source_missing: { key: "diagnosticCode_clone_source_missing" },
  project_not_ready: { key: "diagnosticCode_project_not_ready" },
  continuity_blocked: { key: "errContinuityBlocked" },
  continuity_confirmation_required: { key: "errContinuityRequiresConfirmation" },
  continuity_unavailable: { key: "errContinuityUnavailable" },
  model_not_configured: { key: "errModelNotConfigured" },
  reference_unavailable: { key: "visualContinuityCode_reference_unavailable" },
  video_first_frame_unsupported: { key: "diagnosticCode_video_first_frame_unsupported" },
  video_keyframe_approval_required: { key: "diagnosticCode_reference_capacity_missing_keyframe" },
  ambiguous_identity: { key: "visualContinuityCode_ambiguous_identity" },
  // 成因有三种：缺已批准的关键帧载体、引用数超出模型容量、模型定义里根本没有参考位。
  // 服务端细节里带载体判定详情（`[referenceRejection=… frameRejection=…]`）时先认最具体的那条，
  // 缺批准只认明确的门禁拒绝原因，通用英文也会出现在模型不支持首帧时，不能据此推断审批状态。
  reference_capacity_insufficient: {
    key: "visualContinuityCode_reference_capacity_insufficient",
    detailVariants: [
      {
        pattern: /referenceRejection=reference_mode_not_declared/,
        key: "diagnosticCode_reference_mode_not_declared",
      },
      {
        pattern: /frameRejection=no_gate_passed_keyframe/,
        key: "diagnosticCode_reference_capacity_missing_keyframe",
      },
    ],
  },
  // 入口在建任务前就拒绝的同一件事（`assets/generate` / `storyboards/generate` 的 409 失败体）：
  // 模型只声明文生图、没有任何参考位，出路是换模型而不是精简引用。
  reference_mode_not_declared: { key: "diagnosticCode_reference_mode_not_declared" },
  continuity_state_conflict: { key: "visualContinuityCode_continuity_state_conflict" },
  visual_gate_confirmation_required: {
    key: "visualContinuityCode_visual_gate_confirmation_required",
  },
  candidate_visual_mismatch: { key: "visualContinuityCode_candidate_visual_mismatch" },
  unverifiable_legacy: { key: "visualContinuityCode_unverifiable_legacy" },
  too_many_references: {
    key: "diagnosticCode_too_many_references",
    countKey: "diagnosticCodeCount_too_many_references",
  },
  reference_count_mismatch: {
    key: "diagnosticCode_reference_count_mismatch",
    countKey: "diagnosticCodeCount_reference_count_mismatch",
  },
  visual_spec_unavailable: { key: "diagnosticCode_visual_spec_unavailable" },
  prompt_concurrent_change: { key: "diagnosticCode_prompt_concurrent_change" },
  unverifiable_attributes: { key: "diagnosticCode_unverifiable_attributes" },
  preserve_identity: { key: "diagnosticCode_preserve_identity" },
  prompt_invalid_asset_aspect: { key: "diagnosticCode_prompt_invalid_asset_aspect" },
  required_tools_incomplete: { key: "diagnosticCode_required_tools_incomplete" },
  incomplete: { key: "diagnosticCode_incomplete" },
  chapter_events_required: { key: "diagnosticCode_chapter_events_required" },
  // 创作文档的准入与落库完成码：入队前 409 / 404 拒绝，或技能跑完却没通过落库校验。
  // 三个码复用既有词条（同一件事不写第二遍文案）：内容已存在、项目简介缺失、请求体非法。
  content_exists: { key: "contentAlreadyExists" },
  version_conflict: { key: "diagnosticCode_version_conflict" },
  project_brief_required: { key: "projectBriefRequired" },
  invalid_input: { key: "errInvalidInput" },
  // 片段计划的 409 判据是骨架未完成（`isSkeletonComplete`），与「世界观」无关：服务端旧名
  // `world_bible_required` 是误导性的，已改为 `clip_plan_skeleton_required`。旧名保留为别名——
  // 历史 `tasks.failure_reason` 行里存的是旧字符串，别名没了它们会退化成通用「生成失败」。
  clip_plan_skeleton_required: { key: "diagnosticCode_clip_plan_skeleton_required" },
  world_bible_required: { key: "diagnosticCode_clip_plan_skeleton_required" },
  story_skeleton_required: { key: "diagnosticCode_story_skeleton_required" },
  adaptation_strategy_required: { key: "diagnosticCode_adaptation_strategy_required" },
  episode_script_required: { key: "diagnosticCode_episode_script_required" },
  shooting_plan_required: { key: "diagnosticCode_shooting_plan_required" },
  episode_assets_required: { key: "diagnosticCode_episode_assets_required" },
  episode_not_found: { key: "diagnosticCode_episode_not_found" },
  // 模型跑完但产出没通过落库校验：文案必须说清「没有保存任何内容」，否则会被读成成功。
  generated_content_missing: { key: "diagnosticCode_generated_content_missing" },
  invalid_creative_document_task: { key: "diagnosticCode_invalid_creative_document_task" },
  // 技能路由 fail-closed 的四类失败；`skill_route_miss` 之外的三个由 `error.code` 透传成 409。
  skill_route_miss: { key: "diagnosticCode_skill_route_miss" },
  skill_route_ambiguous: { key: "diagnosticCode_skill_route_ambiguous" },
  skill_route_skill_unknown: { key: "diagnosticCode_skill_route_skill_unknown" },
  skill_route_skill_disabled: { key: "diagnosticCode_skill_route_skill_disabled" },
  // 路由级 404：项目不可见（不是「集不存在」，那是 `episode_not_found`）。
  not_found: { key: "diagnosticCode_not_found" },
  // 骨架分段的硬失败：会原样落进 `tasks.failure_reason`，所以必须可读。
  story_source_required: { key: "diagnosticCode_story_source_required" },
  skeleton_stage_dependency_missing: { key: "diagnosticCode_skeleton_stage_dependency_missing" },
  skeleton_source_changed: { key: "diagnosticCode_skeleton_source_changed" },
  skeleton_content_changed: { key: "diagnosticCode_skeleton_content_changed" },
  skeleton_episode_sources_invalid: { key: "diagnosticCode_skeleton_episode_sources_invalid" },
  stalled: { key: "diagnosticCode_stalled" },
  timeout: { key: "diagnosticCode_timeout" },
  asset_extract_unknown_source_chunk: { key: "diagnosticCode_asset_extract_unknown_source_chunk" },
  // 后缀是 `字段路径(约束)` 列表（如 `:visualSpec.immutableTraits(max 64, got 80)`），
  // 由 `assetFieldDetailText` 翻成本地化字段名与约束；格式由服务端 `parseAssetRowOrThrowCoded` 产生。
  asset_visual_spec_invalid: { key: "diagnosticCode_asset_visual_spec_invalid", fieldDetail: true },
  asset_row_invalid: { key: "diagnosticCode_asset_row_invalid", fieldDetail: true },
  llm_output_json_invalid: { key: "diagnosticCode_llm_output_json_invalid" },
  // 连续性面板里用户在页面上确认放行时写进选中依据的理由码。
  page_visual_gate_confirmation: { key: "diagnosticCode_page_visual_gate_confirmation" },
  // 交付墙质量门证据里的理由码：复用连续性质量面板已有的白话词条。
  vision_model_unavailable: { key: "continuityQualityReason_vision_model_unavailable" },
  frame_extraction_unavailable: { key: "continuityQualityReason_frame_extraction_unavailable" },
  candidate_strip_manual_keyframe_approval: {
    key: "diagnosticCode_candidate_strip_manual_keyframe_approval",
  },
  // 任务页失败原因（F-140）：服务端把这些码写进 `tasks.failure_reason`，有的带 `[码] 中文原文; will not retry…` 尾巴。
  identity_conflict: { key: "diagnosticCode_identity_conflict" },
  minimax_h3_basic_wide_shot_requires_first_frame: {
    key: "diagnosticCode_minimax_h3_basic_wide_shot_requires_first_frame",
  },
  // 后缀是状态机原因（如 `:invalid_transition`），对创作者无意义，不进白话。
  video_track_start_transition_failed: {
    key: "diagnosticCode_video_track_start_transition_failed",
  },
  prompt_dialogue_leak: { key: "diagnosticCode_prompt_dialogue_leak" },
  // 2026-10-07 成片缺陷修复：旧版本轨提示词会被 H3 念出来 / 画成字幕；分镜图不能用只会复制参考图的 ref 档位。
  video_prompt_needs_regeneration: { key: "diagnosticCode_video_prompt_needs_regeneration" },
  storyboard_ref_tier_not_allowed: { key: "diagnosticCode_storyboard_ref_tier_not_allowed" },
  prompt_changed: { key: "diagnosticCode_prompt_changed" },
  // 旧数据写成 `out_of_range:target duration is outside the selected profile`，后缀是英文说明，不进白话。
  out_of_range: { key: "diagnosticCode_out_of_range" },
  // ComfyUI 提交失败（D-210/D-211）：服务端消息以 `[码] 原文` 开头，原文含的「无法连接到生成服务」
  // 不得抢走这些码的白话（见 `diagnosticReasonText` 的优先级）。
  comfy_submission_not_delivered: {
    key: "diagnosticCode_comfy_submission_not_delivered",
    retryKeys: {
      retrying: "diagnosticCode_comfy_submission_retrying",
      exhausted: "diagnosticCode_comfy_submission_exhausted",
    },
  },
  comfy_submission_reconciling: { key: "diagnosticCode_comfy_submission_reconciling" },
  comfy_submission_unconfirmed: { key: "diagnosticCode_comfy_submission_unconfirmed" },
  // 入库前去除原声失败（D-215）：服务端写 `video_audio_strip_failed: 细节`，细节不进白话。
  video_audio_strip_failed: { key: "diagnosticCode_video_audio_strip_failed" },
  // 同一个码承载四种成因：上下文超长、连接不上、模型名不在连接上、重试耗尽；靠细节文本区分，其余用通用句。
  provider_error: {
    key: "diagnosticCode_provider_error",
    detailVariants: [
      // 有的网关只回一句「超上下文了」而服务端没把它认成容量错误（历史失败行），
      // 这里同样要给「输入超长」的白话，而不是「换一个模型」。
      {
        pattern:
          /maximum context length|context_length_exceeded|Input is too long|token context limit|too long for (?:this|the selected) model/i,
        key: "diagnosticCode_provider_error_context",
      },
      {
        pattern: /Cannot connect|Connect Timeout|ECONNREFUSED|ENOTFOUND|fetch failed/i,
        key: "diagnosticCode_provider_error_connect",
      },
      // 模型名不在连接上（如本地占位名没对上服务实际加载的模型）：重试与等待都无用，必须改选。
      { pattern: /unknown model/i, key: "diagnosticCode_provider_error_unknown_model" },
      // 4xx 明确拒绝（密钥失效、无权限）：重试不会变好，必须去改连接配置（2026-10-11）。
      {
        pattern: /\b(401|403)\b|unauthorized|invalid api key|forbidden|permission denied/i,
        key: "diagnosticCode_provider_error_auth",
      },
    ],
  },
  // 输入本身放不进模型（2026-10-11）：窗口与报告输入都在原文里，两种成因分开说。
  // 不报数字的容量拒绝（网关只回一句「Input is too long」）没有可填的数字，单独一条通用句——
  // 否则 base 里的 `{input}`/`{window}` 会原样留下花括号。
  deterministic_input_error: {
    key: "diagnosticCode_deterministic_input_error",
    numberParams: capacityNumbers,
    detailVariants: [
      {
        pattern: /needs the whole \d+-token context window for its input/i,
        key: "diagnosticCode_deterministic_input_error_window_full",
      },
      {
        pattern: /\d+-token context window[\s\S]*?at least \d+ input tokens/i,
        key: "diagnosticCode_deterministic_input_error",
      },
      {
        pattern: /exceeds the model's token context limit|context_length_exceeded/i,
        key: "diagnosticCode_deterministic_input_error_uncounted",
      },
    ],
  },
  budget_exhausted: { key: "diagnosticCode_budget_exhausted" },
  output_limit: { key: "diagnosticCode_output_limit" },
  invalid_output: { key: "diagnosticCode_invalid_output" },
  tool_contract_error: { key: "diagnosticCode_tool_contract_error" },
  billing_request_completed: { key: "diagnosticCode_billing_request_completed" },
  billing_request_pending: { key: "diagnosticCode_billing_request_pending" },
  export_candidate_stale: { key: "diagnosticCode_export_candidate_stale" },
  export_candidate_draft: { key: "diagnosticCode_export_candidate_draft" },
  export_delivery_gate_failed: { key: "diagnosticCode_export_delivery_gate_failed" },
  remote_generation_failed: { key: "diagnosticCode_remote_generation_failed" },
  provider_rejected: { key: "diagnosticCode_provider_rejected" },
  submission_unknown: { key: "diagnosticCode_submission_unknown" },
  skeleton_source_locked: { key: "diagnosticCode_skeleton_source_locked" },
  tts_line_duration_unreadable: { key: "diagnosticCode_tts_line_duration_unreadable" },
  image_inline_invalid: { key: "diagnosticCode_image_inline_invalid" },
  image_result_pending: { key: "diagnosticCode_image_result_pending" },
  refine_source_changed: { key: "diagnosticCode_refine_source_changed" },
  refine_result_geometry_mismatch: { key: "diagnosticCode_refine_result_geometry_mismatch" },
  refine_composite_mismatch: { key: "diagnosticCode_refine_composite_mismatch" },
  refine_payload_invalid: { key: "diagnosticCode_refine_payload_invalid" },
  refine_mask_invalid: { key: "diagnosticCode_refine_mask_invalid" },
  refine_markup_invalid: { key: "diagnosticCode_refine_markup_invalid" },
  refine_mask_empty: { key: "diagnosticCode_refine_mask_empty" },
  refine_source_not_ready: { key: "diagnosticCode_refine_source_not_ready" },
  refine_source_too_large: { key: "diagnosticCode_refine_source_too_large" },
  refine_capability_unverified: { key: "diagnosticCode_refine_capability_unverified" },
  grid_split_no_output: { key: "diagnosticCode_grid_split_no_output" },
  grid_assignment_invalid: { key: "diagnosticCode_grid_assignment_invalid" },
  grid_destination_not_found: { key: "diagnosticCode_grid_destination_not_found" },
  grid_layout_invalid: { key: "diagnosticCode_grid_layout_invalid" },
  grid_cell_too_small: { key: "diagnosticCode_grid_cell_too_small" },
  prompt_view_spec_invalid: { key: "diagnosticCode_prompt_view_spec_invalid" },
  prompt_lighting_invalid: { key: "diagnosticCode_prompt_lighting_invalid" },
  cancelled: { key: "diagnosticCode_cancelled" },
  provider_poll_unavailable: { key: "diagnosticCode_provider_poll_unavailable" },
  remote_result_pending: { key: "diagnosticCode_remote_result_pending" },
  proxy_unreachable: { key: "diagnosticCode_proxy_unreachable" },
  proxy_auth_failed: { key: "diagnosticCode_proxy_auth_failed" },
  proxy_tunnel_refused: { key: "diagnosticCode_proxy_tunnel_refused" },
  system_proxy_unsupported: { key: "diagnosticCode_system_proxy_unsupported" },
  system_proxy_unreadable: { key: "diagnosticCode_system_proxy_unreadable" },
  proxy_credentials_missing: { key: "diagnosticCode_proxy_credentials_missing" },
  outbound_network_config_invalid: { key: "diagnosticCode_outbound_network_config_invalid" },
  url_invalid: { key: "diagnosticCode_url_invalid" },
  url_forbidden: { key: "diagnosticCode_url_forbidden" },
  redirect_cross_origin_blocked: { key: "diagnosticCode_redirect_cross_origin_blocked" },
  redirect_limit: { key: "diagnosticCode_redirect_limit" },
  remote_result_link_expired: { key: "diagnosticCode_remote_result_link_expired" },
  remote_result_unavailable: { key: "diagnosticCode_remote_result_unavailable" },
  remote_result_too_large: { key: "diagnosticCode_remote_result_too_large" },
  remote_recovery_interrupted: { key: "diagnosticCode_remote_recovery_interrupted" },
  remote_recovery_abandoned: { key: "diagnosticCode_remote_recovery_abandoned" },
  recovery_action_not_allowed: { key: "diagnosticCode_recovery_action_not_allowed" },
  // 个人连接试生成（D-1211 / D-1212）：worker 写进行的错误码与路由返回的稳定码。
  trial_failed: { key: "diagnosticCode_trial_failed" },
  trial_state_invalid: { key: "diagnosticCode_trial_state_invalid" },
  trial_requires_personal_connection: { key: "diagnosticCode_trial_requires_personal_connection" },
  trial_credentials_changed: { key: "diagnosticCode_trial_credentials_changed" },
  trial_model_unsupported: { key: "diagnosticCode_trial_model_unsupported" },
  trial_interrupted: { key: "diagnosticCode_trial_interrupted" },
  trial_task_failed: { key: "diagnosticCode_trial_task_failed" },
  trial_active: { key: "diagnosticCode_trial_active" },
  agent_turn_busy: { key: "diagnosticCode_agent_turn_busy" },
  agent_turn_idle: { key: "diagnosticCode_agent_turn_idle" },
  agent_compressing: { key: "diagnosticCode_agent_compressing" },
  agent_queue_full: { key: "diagnosticCode_agent_queue_full" },
  queue_item_gone: { key: "diagnosticCode_queue_item_gone" },
  queue_text_only: { key: "diagnosticCode_queue_text_only" },
  queue_empty: { key: "diagnosticCode_queue_empty" },
  edit_point_unavailable: { key: "diagnosticCode_edit_point_unavailable" },
  branch_point_unavailable: { key: "diagnosticCode_branch_point_unavailable" },
  message_not_found: { key: "diagnosticCode_message_not_found" },
  trial_connection_untested: { key: "diagnosticCode_trial_connection_untested" },
  trial_confirmation_required: { key: "diagnosticCode_trial_confirmation_required" },
  trial_not_active: { key: "diagnosticCode_trial_not_active" },
  export_candidate_not_exportable: { key: "diagnosticCode_export_candidate_not_exportable" },
  billing_request_active: { key: "diagnosticCode_billing_request_active" },
  // 音色库 / 音效库 / 成片质量警示（D-410、D-422、D-322）：路由返回的稳定码、worker 写进任务失败原因的码、
  // 入库校验与分镜规划警示码都在这里翻成白话；`sound_qa_failed` 的子码由 `soundQaCodeText` 逐条翻译。
  voice_no_unique_voice: { key: "diagnosticCode_voice_no_unique_voice" },
  voice_gender_unknown: { key: "diagnosticCode_voice_gender_unknown" },
  voice_not_bound: { key: "diagnosticCode_voice_not_bound" },
  voice_profile_not_ready: { key: "diagnosticCode_voice_profile_not_ready" },
  voice_profile_unavailable: { key: "diagnosticCode_voice_profile_unavailable" },
  voice_profile_in_use: { key: "diagnosticCode_voice_profile_in_use" },
  voice_locked: { key: "diagnosticCode_voice_locked" },
  narrator_voice_missing: { key: "diagnosticCode_narrator_voice_missing" },
  tts_reference_clone_unsupported: { key: "diagnosticCode_tts_reference_clone_unsupported" },
  tts_mode_unsupported: { key: "diagnosticCode_tts_mode_unsupported" },
  tts_instructions_unsupported: { key: "diagnosticCode_tts_instructions_unsupported" },
  tts_reference_transcript_required: { key: "diagnosticCode_tts_reference_transcript_required" },
  voice_description_invalid: { key: "diagnosticCode_voice_description_invalid" },
  voice_consent_required: { key: "diagnosticCode_voice_consent_required" },
  voice_transcript_required: { key: "diagnosticCode_voice_transcript_required" },
  voice_sample_too_short: { key: "diagnosticCode_voice_sample_too_short" },
  voice_sample_too_long: { key: "diagnosticCode_voice_sample_too_long" },
  voice_anchor_clipped: { key: "diagnosticCode_voice_anchor_clipped" },
  voice_anchor_leading_silence: { key: "diagnosticCode_voice_anchor_leading_silence" },
  voice_anchor_missing: { key: "diagnosticCode_voice_anchor_missing" },
  voice_anchor_unmeasurable: { key: "diagnosticCode_voice_anchor_unmeasurable" },
  storyboard_no_dialogue: { key: "diagnosticCode_storyboard_no_dialogue" },
  dialogue_overflow: { key: "diagnosticCode_dialogue_overflow" },
  character_sheet_unconfirmed: { key: "diagnosticCode_character_sheet_unconfirmed" },
  sound_declaration_required: { key: "diagnosticCode_sound_declaration_required" },
  sound_license_invalid: { key: "diagnosticCode_sound_license_invalid" },
  sound_attribution_required: { key: "diagnosticCode_sound_attribution_required" },
  sound_qa_failed: { key: "diagnosticCode_sound_qa_failed" },
  sound_qa_unavailable: { key: "diagnosticCode_sound_qa_unavailable" },
  invalid_category: { key: "diagnosticCode_invalid_category" },
  scene_bed_cannot_be_disabled: { key: "diagnosticCode_scene_bed_cannot_be_disabled" },
  file_required: { key: "diagnosticCode_file_required" },
  invalid_media_type: { key: "diagnosticCode_invalid_media_type" },
  payload_too_large: { key: "diagnosticCode_payload_too_large" },
  invalid_relation: { key: "diagnosticCode_invalid_relation" },
  sfx_unmapped: { key: "diagnosticCode_sfx_unmapped" },
  sfx_missing: { key: "diagnosticCode_sfx_missing" },
  // 成片装配 / 全片合集（D-513）：装配入口与合集路由的错误码、装配失败码，以及预检的逐轨阻断原因。
  assembly_blocked: { key: "diagnosticCode_assembly_blocked" },
  stale_selection: { key: "diagnosticCode_stale_selection" },
  series_blocked: { key: "diagnosticCode_series_blocked" },
  compilation_stale: { key: "diagnosticCode_compilation_stale" },
  invalid_transition: { key: "diagnosticCode_invalid_transition" },
  already_exists: { key: "diagnosticCode_already_exists" },
  assembly_source_changed: { key: "diagnosticCode_assembly_source_changed" },
  track_master_failed: { key: "diagnosticCode_track_master_failed" },
  track_master_gate_failed: { key: "diagnosticCode_track_master_gate_failed" },
  timeline_stale: { key: "diagnosticCode_timeline_stale" },
  timeline_trim_out_of_range: { key: "diagnosticCode_timeline_trim_out_of_range" },
  series_true_peak_exceeded: { key: "diagnosticCode_series_true_peak_exceeded" },
  no_tracks: { key: "diagnosticCode_no_tracks" },
  no_selected_video: { key: "diagnosticCode_no_selected_video" },
  track_without_shots: { key: "diagnosticCode_track_without_shots" },
  source_stale: { key: "diagnosticCode_source_stale" },
  source_unverifiable: { key: "diagnosticCode_source_unverifiable" },
  source_gate_failed: { key: "diagnosticCode_source_gate_failed" },
  source_gate_unchecked: { key: "diagnosticCode_source_gate_unchecked" },
  aspect_mixed: { key: "diagnosticCode_aspect_mixed" },
  aspect_not_deliverable: { key: "diagnosticCode_aspect_not_deliverable" },
  aspect_mismatch: { key: "diagnosticCode_aspect_mismatch" },
  dialogue_audio_missing: { key: "diagnosticCode_dialogue_audio_missing" },
  dialogue_audio_stale: { key: "diagnosticCode_dialogue_audio_stale" },
  dialogue_exceeds_clip: { key: "diagnosticCode_dialogue_exceeds_clip" },
  source_below_720p: { key: "diagnosticCode_source_below_720p" },
  // 首帧版式 / 复制存疑（D-314）：服务端写 `keyframe_confirmation_required: 存疑项 {证据 JSON}`，
  // 存疑项紧跟冒号，证据 JSON 里也有 verdict 字样，所以只锚定冒号后的存疑项判断成因。
  keyframe_confirmation_required: {
    key: "diagnosticCode_keyframe_confirmation_required",
    detailVariants: [
      {
        pattern:
          /keyframe_confirmation_required:\s*(?:layout_suspected\+copy_suspected|copy_suspected\+layout_suspected)/,
        key: "diagnosticCode_keyframe_confirmation_both",
      },
      {
        pattern: /keyframe_confirmation_required:\s*layout_suspected(?!\+)/,
        key: "diagnosticCode_keyframe_confirmation_layout",
      },
      {
        pattern: /keyframe_confirmation_required:\s*copy_suspected(?!\+)/,
        key: "diagnosticCode_keyframe_confirmation_copy",
      },
    ],
  },
  // 项目包导入导出与兼容预览（D-1110、D-1113、D-1118）。
  archive_too_large: { key: "diagnosticCode_archive_too_large" },
  archive_disk_space: { key: "diagnosticCode_archive_disk_space" },
  upload_incomplete: { key: "diagnosticCode_upload_incomplete" },
  preview_unavailable: { key: "diagnosticCode_preview_unavailable" },
  preview_failed: { key: "diagnosticCode_preview_failed" },
  // 参考片拉片与分镜建议（D-803、D-807）。
  breakdown_source_missing: { key: "diagnosticCode_breakdown_source_missing" },
  breakdown_source_not_video: { key: "diagnosticCode_breakdown_source_not_video" },
  breakdown_source_no_video: { key: "diagnosticCode_breakdown_source_no_video" },
  breakdown_source_too_long: { key: "diagnosticCode_breakdown_source_too_long" },
  breakdown_source_unreadable: { key: "diagnosticCode_breakdown_source_unreadable" },
  breakdown_not_resumable: { key: "diagnosticCode_breakdown_not_resumable" },
  breakdown_dialogue_not_retryable: { key: "diagnosticCode_breakdown_dialogue_not_retryable" },
  breakdown_shots_not_ready: { key: "diagnosticCode_breakdown_shots_not_ready" },
  breakdown_not_ready: { key: "diagnosticCode_breakdown_not_ready" },
  breakdown_task_superseded: { key: "diagnosticCode_breakdown_task_superseded" },
  suggestion_storyboard_mismatch: { key: "diagnosticCode_suggestion_storyboard_mismatch" },
  suggestion_not_pending: { key: "diagnosticCode_suggestion_not_pending" },
  suggestion_revert_conflict: { key: "diagnosticCode_suggestion_revert_conflict" },
  suggestion_not_found: { key: "diagnosticCode_suggestion_not_found" },
  suggestion_edit_rejected: { key: "diagnosticCode_suggestion_edit_rejected" },
  // 模型专属参数（D-1205、D-1208）。
  model_parameter_condition_unmet: { key: "diagnosticCode_model_parameter_condition_unmet" },
  model_parameters_require_model: { key: "diagnosticCode_model_parameters_require_model" },
  model_parameter_conflict: { key: "diagnosticCode_model_parameter_conflict" },
  // 配音剪辑（D-1215、D-1220）。
  audio_edit_source_not_ready: { key: "audioEdit.error.audio_edit_source_not_ready" },
  audio_edit_lines_unavailable: { key: "audioEdit.error.audio_edit_lines_unavailable" },
  audio_edit_use_lines_mode: { key: "audioEdit.error.audio_edit_use_lines_mode" },
  audio_edit_source_mismatch: { key: "audioEdit.error.audio_edit_source_mismatch" },
  audio_edit_range_out_of_bounds: { key: "audioEdit.error.audio_edit_range_out_of_bounds" },
  audio_edit_output_too_short: { key: "audioEdit.error.audio_edit_output_too_short" },
  audio_edit_line_unknown: { key: "audioEdit.error.audio_edit_line_unknown" },
  audio_edit_noop: { key: "audioEdit.error.audio_edit_noop" },
  audio_edit_fit_out_of_range: { key: "audioEdit.error.audio_edit_fit_out_of_range" },
  audio_edit_duration_mismatch: { key: "audioEdit.error.audio_edit_duration_mismatch" },
};

/** 没有机器码、只有英文自由文本的服务端失败原因：按文本特征映射到词条。 */
interface TextEntry {
  pattern: RegExp;
  key: string;
  /** 从命中结果取出模板占位符的值。 */
  params?: (match: RegExpExecArray) => Record<string, string>;
}

const TEXT_ENTRIES: readonly TextEntry[] = [
  { pattern: /LLM stream idle for \d+\s*ms/i, key: "diagnosticCode_llm_stream_idle" },
  { pattern: /Track has no video prompt/i, key: "diagnosticCode_track_has_no_video_prompt" },
  {
    pattern: /needs (\d+) reference images?, but (\d+)/i,
    key: "diagnosticCode_workflow_missing_reference_image",
    params: (match) => ({ needed: match[1] ?? "", provided: match[2] ?? "" }),
  },
  {
    pattern: /No ComfyUI image workflow registered/i,
    key: "diagnosticCode_comfy_image_workflow_missing",
  },
  // 章节大纲响应里没有 JSON 数组：与「模型返回格式不对」同一成因，复用其白话。
  {
    pattern: /chapter outline response contained no JSON array/i,
    key: "diagnosticCode_llm_output_json_invalid",
  },
  // `comfyClient` 写进失败原因的中文连接失败原文（含内网地址与网络提示）：识别后与 en / ja 同用通用白话，
  // 原文只留在调用方的「原文」折叠里。用转义写「无法连接到生成服务」，客户端模块不放中文字面量。
  {
    pattern: /无法连接到生成服务/,
    key: "diagnosticCode_generation_service_unreachable",
  },
  // 旧数据：模型输出不是合法 JSON 时服务端直接抛了解析器原文。
  { pattern: /Failed to parse JSON/i, key: "diagnosticCode_llm_output_json_invalid" },
];

function textEntryText(reason: string, t: Dict): string | null {
  for (const entry of TEXT_ENTRIES) {
    const match = entry.pattern.exec(reason);
    if (!match) continue;
    const template = dictText(t, entry.key);
    if (template) return interpolateMessage(template, entry.params?.(match) ?? {});
  }
  return null;
}

/** 入库校验（`soundAssetQa`）的判定码：`sound_qa_failed` 的 `codes` 逐条翻成白话；未知码回退通用文案。 */
export function soundQaCodeText(code: string, t: Dict): string {
  return dictText(t, `soundQaCode_${code}`) ?? genericDiagnosticText(t);
}

/** 已登记的全部诊断码，测试据此逐个核对三语词条。 */
export const DIAGNOSTIC_CODES: readonly string[] = Object.keys(DIAGNOSTIC_ENTRIES);

/** 词条模板的数值：显式传入的 params 优先，其余由码自己的 `numberParams` 从原文里抽。 */
function numbersFor(
  entry: DiagnosticEntry,
  detail: string,
  params?: DiagnosticParams,
): Record<string, string> {
  const extracted = entry.numberParams?.(detail) ?? {};
  const explicit: Record<string, string> = {};
  if (params?.window !== undefined) explicit.window = params.window;
  if (params?.input !== undefined) explicit.input = params.input;
  return { ...extracted, ...explicit };
}

function dictText(t: Dict, key: string): string | null {
  const value = (t as unknown as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : null;
}

// 约束按「条数」计量的字段；其余（含下标项）按字符计。
const LIST_FIELDS = new Set([
  "aliases",
  "negativeTraits",
  "immutableTraits",
  "defaultCostume",
  "signatureMarks",
  "anchors",
  "zones",
  "entrances",
  "cameraAxes",
  "palette",
  "interactionConstraints",
  "lockedFields",
  "sourceRefs",
  "ownerCharacterIds",
  "sourceChunkIds",
  "episodes",
]);

// 一项 `路径(约束)`：路径只含字母数字与 . _ $ [ ] -，约束是括号里的短文本（可含逗号）。
const FIELD_ITEM = /([\w.$[\]-]+)(?:\(([^)]*)\))?/;

/** 从原因文本取出 `code:` 之后的 `路径(约束),路径…` 列表；没有后缀返回空数组。 */
function readFieldSuffix(code: string, text: string): Array<{ path: string; constraint: string }> {
  const match = new RegExp(`${code}:((?:${FIELD_ITEM.source},?)+)`).exec(text);
  if (!match?.[1]) return [];
  return [...match[1].matchAll(new RegExp(FIELD_ITEM.source, "g"))].map((part) => ({
    path: part[1] ?? "",
    constraint: part[2] ?? "",
  }));
}

/** 单条约束的白话；认不出的约束（如 `expected string, got number`）返回 null，只显示字段名。 */
function constraintText(t: Dict, path: string, constraint: string): string | null {
  const match = /^(max|min) (\d+), got (\d+)$/.exec(constraint);
  if (!match) return null;
  const [, kind, limit, got] = match;
  const segments = path.split(".");
  const last = segments[segments.length - 1] ?? "";
  const unit = LIST_FIELDS.has(last) ? "items" : "chars";
  if (kind === "min" && unit === "chars" && Number(got) === 0) {
    return dictText(t, "diagnosticAssetConstraint_empty");
  }
  const template = dictText(t, `diagnosticAssetConstraint_${kind}_${unit}`);
  return template ? interpolateMessage(template, { limit: limit ?? "", got: got ?? "" }) : null;
}

/** 本地化字段名：去掉 `visualSpec.` 前缀与下标，最后一个字段有词条就用词条，否则原样显示路径。 */
function fieldLabel(t: Dict, path: string): string {
  const names = path.split(".").filter((segment) => !/^\d+$/.test(segment));
  const last = names[names.length - 1] ?? path;
  return dictText(t, `diagnosticAssetField_${last}`) ?? path;
}

/** 把字段路径与约束列表拼成「涉及字段：…」；无后缀时返回 null。 */
function assetFieldDetailText(code: string, text: string, t: Dict, base: string): string | null {
  const parts = readFieldSuffix(code, text);
  if (parts.length === 0) return null;
  const sentence = dictText(t, "diagnosticAssetFieldsSentence");
  const itemTemplate = dictText(t, "diagnosticAssetFieldItem");
  if (!sentence || !itemTemplate) return null;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of parts) {
    const field = fieldLabel(t, part.path);
    if (seen.has(field)) continue;
    seen.add(field);
    const constraint = constraintText(t, part.path, part.constraint);
    items.push(constraint ? interpolateMessage(itemTemplate, { field, constraint }) : field);
  }
  const separator = dictText(t, "diagnosticAssetFieldSeparator") ?? ", ";
  return interpolateMessage(sentence, { base, fields: items.join(separator) });
}

/** 门禁（质量门）状态词的白话，如 current / stale / unchecked / manual / fail；未登记的状态词原样返回。 */
export function diagnosticGateStatusText(status: string, t: Dict): string {
  return dictText(t, `diagnosticGateStatus_${status}`) ?? status;
}

/** 已知码的白话；码未登记或字典缺词条返回 null，调用方决定如何兜底。 */
export function knownDiagnosticCodeText(
  code: string,
  t: Dict,
  params?: DiagnosticParams,
): string | null {
  // 服务端可能写成「码:对象 id」（如 `asset_extract_unknown_source_chunk:<chunkId>`），后缀不进白话。
  const entry = DIAGNOSTIC_ENTRIES[code] ?? DIAGNOSTIC_ENTRIES[code.split(":")[0] ?? ""];
  if (!entry) return null;
  if (
    entry.countKey &&
    typeof params?.referenceCount === "number" &&
    typeof params?.max === "number"
  ) {
    const template = dictText(t, entry.countKey);
    if (template) {
      return interpolateMessage(template, { count: params.referenceCount, max: params.max });
    }
  }
  const detail = params?.detail ?? code;
  for (const variant of entry.detailVariants ?? []) {
    const text = variant.pattern.test(detail) ? dictText(t, variant.key) : null;
    if (text) return interpolateMessage(text, numbersFor(entry, detail, params));
  }
  if (entry.retryKeys) {
    const retry = /will (not )?retry \((\d+)\/(\d+)\)/.exec(detail);
    if (retry) {
      const [, notRetry, count, max] = retry;
      // 「第 N 次」是即将发起的这一次；用尽时 count 已等于 max。max 为 0 说明没有自动重提预算，用通用句。
      const template =
        Number(max) > 0
          ? dictText(t, notRetry ? entry.retryKeys.exhausted : entry.retryKeys.retrying)
          : null;
      if (template) return interpolateMessage(template, { attempt: count ?? "", max: max ?? "" });
    }
  }
  const base = dictText(t, entry.key);
  if (base && entry.numberParams) {
    return interpolateMessage(base, numbersFor(entry, detail, params));
  }
  if (base && entry.fieldDetail) {
    const baseCode = DIAGNOSTIC_ENTRIES[code] ? code : (code.split(":")[0] ?? code);
    return assetFieldDetailText(baseCode, detail.includes(":") ? detail : code, t, base) ?? base;
  }
  return base;
}

/** 通用兜底：不显示原码，宁可说「生成失败」。 */
export function genericDiagnosticText(t: Dict): string {
  return dictText(t, "mediaGenerationFailed") ?? t.operationFailed;
}

/** 码的白话；无词条时回退通用「生成失败」而不是原码。 */
export function diagnosticCodeText(code: string, t: Dict, params?: DiagnosticParams): string {
  return knownDiagnosticCodeText(code, t, params) ?? genericDiagnosticText(t);
}

/** 原因开头的结构码是外层结论，优先于原始服务诊断里嵌套的码。 */
function leadingDiagnosticCode(text: string): string | null {
  const match = /^\s*(?:Error:\s*)?(?:\[([a-z][a-z0-9_]*)\]|([a-z][a-z0-9_]*)(?=\s*:|\s*$))/i.exec(
    text,
  );
  const code = match?.[1] ?? match?.[2];
  return code && DIAGNOSTIC_ENTRIES[code] ? code : null;
}

/** 优先取外层结构码，再按词边界查内嵌的已登记码，避免把后缀标识误当码。 */
export function findDiagnosticCode(text: string): string | null {
  const leading = leadingDiagnosticCode(text);
  if (leading) return leading;
  for (const code of DIAGNOSTIC_CODES) {
    const at = text.indexOf(code);
    if (at === -1) continue;
    const before = at === 0 ? "" : (text[at - 1] ?? "");
    const after = text[at + code.length] ?? "";
    if (!/[a-z0-9_]/i.test(before) && !/[a-z0-9_]/i.test(after)) return code;
  }
  return null;
}

/**
 * 失败原因文本的展示形态：原因里含已登记的码就换成白话；未知机器码回退通用说明。
 * 其余自由文本保持原样；传了 `params.locale` 且原文语种与界面不符时，也显示通用文案。
 * 原始详情由调用方独立保留，不把排查文本当作摘要。
 * 供失败原因本来就是自由文本的位置使用（任务摘要、行内失败提示、反馈提示），不替未知原因编造文案。
 */
export function diagnosticReasonText(reason: string, t: Dict, params?: DiagnosticParams): string {
  const code = findDiagnosticCode(reason);
  // 外层结论及 ComfyUI 提交分类优先，旧原文规则不能把已受理误译成「未送达」。
  const fromText =
    leadingDiagnosticCode(reason) || code?.startsWith("comfy_submission_")
      ? null
      : textEntryText(reason, t);
  if (fromText) return fromText;
  // 调用方可能只传了原因的首句；成因分叉要看全文，所以优先用调用方给的 detail。
  const known = code
    ? knownDiagnosticCodeText(code, t, { ...params, detail: params?.detail ?? reason })
    : null;
  if (known) return known;
  // 摘要不能暴露未登记的机器码；TaskFailureDetails 独立保留无码自由详情，便于排查。
  const trimmed = reason.trim();
  if (
    MACHINE_CODE_PATTERN.test(trimmed) ||
    /^(?:Error:\s*)?[a-z][a-z0-9]*_[a-z0-9_]*(?=[:\s]|$)/i.test(trimmed) ||
    /^\[[a-z][a-z0-9_]*\]/i.test(trimmed)
  ) {
    return genericDiagnosticText(t);
  }
  if (isForeignScript(reason, params?.locale)) return genericDiagnosticText(t);
  // Zod 等结构化错误数组不作摘要；原始数组由调用方放进详情。
  if (params?.locale && reason.trimStart().startsWith("[") && !CJK_PATTERN.test(reason)) {
    return genericDiagnosticText(t);
  }
  return reason;
}

/** 展开详情保留可用于取回结果的原任务、文件与服务说明；裸码及单个内部标识不重复展示。 */
export function diagnosticReasonDetailsText(
  reason: string,
  t: Dict,
  params?: DiagnosticParams,
): string {
  const code = findDiagnosticCode(reason);
  if (!code) return reason;
  const explanation = diagnosticReasonText(reason, t, params);
  // 任务中心可在提交分类外再包一层码。只剥离这个已知前缀，保留服务原文中的方括号。
  let source = reason;
  if (code.startsWith("comfy_submission_")) {
    source = source.replace(/^(\s*(?:Error:\s*)?)\[comfy_submission_error\]\s*/, "$1");
    if (DIAGNOSTIC_ENTRIES[code]?.retryKeys) {
      source = source.replace(
        /; will (?:not )?retry \(\d+\/\d+\)(?:; next action: [\w_]+)?\s*$/,
        "",
      );
    }
  }
  const detail = source
    .replace(code, "")
    .replace(/^\s*Error:\s*/i, "")
    .replace(/^\s*\[\]\s*/, "")
    .replace(/^\s*:\s*/, "")
    .trim();
  return !detail || MACHINE_CODE_PATTERN.test(detail) ? explanation : `${explanation}\n\n${detail}`;
}

// 假名：日文界面文案必含假名，纯汉字原文才视为服务端遗留的中文。
const KANA_PATTERN = /[぀-ヿ]/;

/** 原文含中日文字符、且与界面语种不符；没传 locale 时一律不算（旧调用保持原样）。 */
function isForeignScript(text: string, locale: string | undefined): boolean {
  if (!locale || locale === "zh" || !CJK_PATTERN.test(text)) return false;
  return locale === "ja" ? !KANA_PATTERN.test(text) : true;
}

// 中日文字符：服务端历史上硬编码的中文 message 会落在这里；用转义写，客户端模块不放中文字面量。
const CJK_PATTERN = /[぀-ヿ㐀-鿿]/;
// 形如 snake_case 的机器码（无空格）。
const MACHINE_CODE_PATTERN = /^[a-z][a-z0-9_.:-]*$/i;

/** 一段服务端文本是否适合直接展示给用户：不是机器码，也不含中日文字符。 */
export function isDisplayableServerText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed !== "" && !MACHINE_CODE_PATTERN.test(trimmed) && !CJK_PATTERN.test(trimmed);
}
