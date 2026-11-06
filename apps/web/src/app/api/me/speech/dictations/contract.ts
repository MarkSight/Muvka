/**
 * 口述识别路由的契约（D-815）：上限常量、错误码与响应形状。路由、测试与客户端口述模块共用同一份。
 * 标「自评」的数值是本期工程判断，不是外部规范。
 */

/** 录音文件体上限，单位 bytes（8 MiB；自评：120 s 的压缩录音通常小于 2 MiB，留足余量）。 */
export const DICTATION_UPLOAD_MAX_BYTES = 8 * 1024 * 1024;

/** 单次口述最长时长，单位 ms（120 s）。 */
export const DICTATION_MAX_MS = 120_000;

/** 单次口述最短时长，单位 ms（500 ms，自评：更短的几乎只可能是误触，识别服务也常拒收）。 */
export const DICTATION_MIN_MS = 500;

/** 时长探测的容差，单位 ms：压缩录音的容器时长与真实时长有小偏差，超出上限太多才拒绝。 */
export const DICTATION_DURATION_SLACK_MS = 2000;

/** 单次识别请求超时，单位 ms（60 s，交互式场景的上界）。 */
export const DICTATION_REQUEST_TIMEOUT_MS = 60_000;

/** 允许的录音容器；按文件头判定，不信声明类型。 */
export const DICTATION_ALLOWED_FORMATS = ["webm", "ogg", "m4a", "wav"] as const;

/** 路由返回的稳定错误码；错误体只含这些码，不含上游原文。 */
export type DictationErrorCode =
  | "unauthorized"
  | "invalid_multipart"
  | "invalid_input"
  | "payload_too_large"
  | "not_found"
  | "transcription_provider_missing"
  | "dictation_unsupported_format"
  | "dictation_no_audio"
  | "dictation_too_short"
  | "dictation_too_long"
  | "transcription_rejected"
  | "transcription_unreachable"
  | "transcription_response_invalid"
  | "transcription_timeout"
  | "dictation_failed";

export interface DictationResponse {
  text: string;
  /** 本次实际发给识别服务的语言提示；没有发送则为 null。 */
  language: string | null;
}
