/**
 * 把命令层的 `DomainFailure` 翻成路由响应：状态码走 `domainErrorStatus`，错误码优先取 message 开头的稳定码。
 *
 * 音色与素材库的命令把细分原因写在 message 开头（`voice_locked: …`、`voice_profile_in_use: …`），
 * 因为 `DomainErrorCode` 是封闭集合，而 UI 需要按细分原因给文案。没有前缀的失败退回领域码本身。
 * 边界：只翻译，不写库；message 是命令层的固定英文句子，不含用户数据，可原样回给客户端。
 */
import type { DomainErrorCode } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { NextResponse } from "next/server";

const STABLE_CODE_PREFIX = /^([a-z][a-z0-9_]*):\s/;

export function domainFailureResponse(failure: { code: DomainErrorCode; message: string }) {
  const stable = STABLE_CODE_PREFIX.exec(failure.message)?.[1];
  return NextResponse.json(
    { error: stable ?? failure.code, message: failure.message },
    { status: domainErrorStatus(failure.code) },
  );
}
