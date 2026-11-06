"use client";

import { api } from "@/lib/api";
/**
 * 媒体兼容预览 hook（D-1118）：
 * 当浏览器不能原生解码某个本站媒体时，按需评估并请求生成兼容预览副本。
 *
 * 约束：
 * 1. 只有 `/api/` 开头的本站地址支持兼容预览；
 * 2. `state === "failed"` 时不触发（D-002 语义不变，已明确失败的生成不发预览请求）；
 * 3. 失败（not_needed / unavailable / 抛错）后状态置 failed，不再重复请求；
 * 4. queued 状态按 2 秒轮询，仅在活动时轮询。
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type CompatStatus = "idle" | "queued" | "ready" | "failed";

export interface UseCompatPreviewOptions {
  url: string | null;
  state?: string;
  active?: boolean;
}

export interface UseCompatPreviewResult {
  status: CompatStatus;
  compatUrl: string | null;
  isCompat: boolean;
  requestCompat: () => void;
}

interface CompatEndpoints {
  postUrl: string;
  postBody: Record<string, unknown>;
  compatGetUrl: string;
}

/** 解析 URL 对应的兼容预览接口与目标地址；非本站媒体或不支持的路由返回 null。 */
function resolveCompatEndpoints(url: string | null): CompatEndpoints | null {
  if (!url || !url.startsWith("/api/")) return null;
  try {
    const parsed = new URL(url, "http://localhost");
    const path = parsed.pathname;

    // 格式 1：/api/projects/:projectId/media?path=...
    const projectMatch = /^\/api\/projects\/([^/]+)\/media$/i.exec(path);
    if (projectMatch?.[1]) {
      const mediaPath = parsed.searchParams.get("path");
      if (!mediaPath) return null;
      const projectId = projectMatch[1];
      return {
        postUrl: `/api/projects/${projectId}/media/compat`,
        postBody: { path: mediaPath },
        compatGetUrl: `/api/projects/${projectId}/media/compat?path=${encodeURIComponent(mediaPath)}`,
      };
    }

    // 格式 2：/api/media-versions/:id
    const versionMatch = /^\/api\/media-versions\/([^/?#]+)$/i.exec(path);
    if (versionMatch?.[1]) {
      const versionId = versionMatch[1];
      return {
        postUrl: `/api/media-versions/${versionId}/compat`,
        postBody: {},
        compatGetUrl: `/api/media-versions/${versionId}/compat`,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function useCompatPreview({
  url,
  state,
  active = true,
}: UseCompatPreviewOptions): UseCompatPreviewResult {
  const [status, setStatus] = useState<CompatStatus>("idle");
  const [compatUrl, setCompatUrl] = useState<string | null>(null);
  const endpointsRef = useRef<CompatEndpoints | null>(null);
  endpointsRef.current = resolveCompatEndpoints(url);

  // 换 URL 时重置全部状态
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset compat preview state when URL changes
  useEffect(() => {
    setStatus("idle");
    setCompatUrl(null);
  }, [url]);

  const requestCompat = useCallback(() => {
    if (state === "failed") return;
    if (status === "failed" || status === "ready" || status === "queued") return;
    const endpoints = endpointsRef.current;
    if (!endpoints) return;

    setStatus("queued");
    void (async () => {
      try {
        const res = await api<{
          status: "ready" | "not_needed" | "unavailable" | "queued";
          taskId?: string;
        }>(endpoints.postUrl, {
          method: "POST",
          json: endpoints.postBody,
        });

        if (res.status === "ready") {
          setCompatUrl(endpoints.compatGetUrl);
          setStatus("ready");
        } else if (res.status === "queued") {
          setStatus("queued");
        } else {
          // not_needed 或 unavailable
          setStatus("failed");
        }
      } catch {
        setStatus("failed");
      }
    })();
  }, [state, status]);

  // 排队中且处于活动状态时每 2 秒轮询一次
  useEffect(() => {
    if (status !== "queued" || !active) return;
    const endpoints = endpointsRef.current;
    if (!endpoints) return;

    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await api<{
            status: "ready" | "not_needed" | "unavailable" | "queued";
          }>(endpoints.postUrl, {
            method: "POST",
            json: endpoints.postBody,
          });

          if (res.status === "ready") {
            setCompatUrl(endpoints.compatGetUrl);
            setStatus("ready");
          } else if (res.status !== "queued") {
            setStatus("failed");
          }
        } catch {
          setStatus("failed");
        }
      })();
    }, 2000);

    return () => clearInterval(timer);
  }, [status, active]);

  return {
    status,
    compatUrl,
    isCompat: status === "ready" && !!compatUrl,
    requestCompat,
  };
}
