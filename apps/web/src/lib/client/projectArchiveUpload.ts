/**
 * 项目包分块上传客户端（D-1113）：
 * 1. POST /api/project-imports 创建分块上传，获得 uploadId 与 chunkBytes；
 * 2. GET /api/project-imports/[uploadId] 检查已收到的分块，支持断点续传；
 * 3. 逐块上传 POST /api/project-imports/[uploadId]/chunks，并上报完成百分比；
 * 4. 全部完成后 POST /api/project-imports/[uploadId]/commit 提交创建项目壳并入队导入任务。
 */
import { api } from "@/lib/api";

export interface ProjectArchiveUploadOptions {
  file: File;
  onProgress?: (percent: number) => void;
  signal?: AbortSignal;
}

export interface ProjectArchiveUploadResult {
  projectId: string;
  taskId: string;
}

/** 取消在途的分块上传并删除暂存。 */
export async function cancelProjectArchiveUpload(uploadId: string): Promise<void> {
  await api(`/api/project-imports/${uploadId}`, { method: "DELETE" });
}

/** 上传项目包（.zip / .muvka.zip），支持百分比回调、取消信号与断点补传。 */
export async function uploadProjectArchive(
  options: ProjectArchiveUploadOptions,
): Promise<ProjectArchiveUploadResult> {
  const { file, onProgress, signal } = options;

  // 1. 初始化上传
  const init = await api<{
    uploadId: string;
    chunkBytes: number;
    chunkCount: number;
  }>("/api/project-imports", {
    method: "POST",
    json: {
      fileName: file.name,
      byteLength: file.size,
    },
    signal,
  });

  const { uploadId, chunkBytes, chunkCount } = init;

  // 2. 检查已接收分块（断点续传支持）
  const status = await api<{ received: number[]; byteLength: number }>(
    `/api/project-imports/${uploadId}`,
    { signal },
  );

  const receivedSet = new Set(status.received ?? []);
  onProgress?.(Math.floor((receivedSet.size / chunkCount) * 100));

  // 3. 逐块上传未接收的分块
  for (let index = 0; index < chunkCount; index++) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    if (receivedSet.has(index)) continue;

    const start = index * chunkBytes;
    const end = Math.min(file.size, (index + 1) * chunkBytes);
    const chunkBlob = file.slice(start, end);

    const formData = new FormData();
    formData.append("index", String(index));
    formData.append("chunk", chunkBlob, "chunk.part");

    const res = await fetch(`/api/project-imports/${uploadId}/chunks`, {
      method: "POST",
      body: formData,
      signal,
    });

    if (!res.ok) {
      let code = "upload_chunk_failed";
      try {
        const json = await res.json();
        if (json.error) code = json.error;
      } catch {
        // ignore
      }
      throw new Error(code);
    }

    receivedSet.add(index);
    onProgress?.(Math.floor((receivedSet.size / chunkCount) * 100));
  }

  // 4. 提交导入
  const committed = await api<ProjectArchiveUploadResult>(
    `/api/project-imports/${uploadId}/commit`,
    {
      method: "POST",
      signal,
    },
  );

  return committed;
}
