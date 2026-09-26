/**
 * 项目变更的通知通道（SSE）：把「哪个项目的哪些域变了」推给前端，页面据此刷新受影响面板。
 *
 * 数据通道：`context.ts` 的任务观察者 → `publishProjectChanges` → `subscribeProjectChanges` →
 * 本路由 → 前端变更订阅组件（`components/agent/ProjectChangeSubscriber.tsx`）。
 * 事件顺序：连接时先发一条 `ready`，其后是心跳 `ping`（25 秒一次）与业务事件 `project_changes`
 * （载荷 `{ changes }`）。本通道没有生成流那种 `started → delta → done | error` 生命周期，
 * 也不承载生成结果。
 * 边界：只做进程内实时通知，不持久化、不补发历史；数据库仍是事实来源——丢掉事件只会让前端晚一步刷新，
 * 消费方重连后重新拉取即可，不需要补偿。
 * 不变量：断开（`abort` 或流被取消）必须退订并清掉心跳，否则监听者集合会随每次连接泄漏。
 */
import { requireProject } from "@/lib/server/guard";
import { subscribeProjectChanges } from "@/lib/server/projectChangeEvents";
import { NextResponse } from "next/server";

/** 强制每次请求都进 handler：SSE 不能被静态化或缓存。 */
export const dynamic = "force-dynamic";
/** 单条连接的最长存活时间，单位秒；到点由平台关闭，客户端按需重连。 */
export const maxDuration = 600;

/**
 * 建立项目变更 SSE 连接。
 *
 * 鉴权：`requireProject`，不可见的项目（未登录、不存在、不属于当前用户、已进回收站）统一 404。
 * 输入：无请求体与查询参数，项目范围只由路径决定。
 * 输出：`text/event-stream`；事件与顺序见文件头，连接保持到客户端断开或平台按 `maxDuration` 关闭。
 * 副作用：订阅进程内广播并启动心跳定时器，断开时都会清理；不写库、不产任务。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const encoder = new TextEncoder();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* 流已关闭——心跳或订阅者与断开请求撞上了 */
        }
      };
      // 先握手再订阅：客户端拿到 ready 就知道后面的事件可信。
      send("ready", { projectId });
      // 心跳无业务含义，只为让连接保持活跃；间隔 25_000 ms。
      heartbeat = setInterval(() => send("ping", { t: Date.now() }), 25_000);
      unsubscribe = subscribeProjectChanges((event) => {
        // 广播是进程级的，事件可能属于别的项目，必须按 projectId 过滤（隔离边界）。
        if (event.projectId !== projectId) return;
        send("project_changes", { changes: event.changes });
      });
      req.signal.addEventListener(
        "abort",
        () => {
          unsubscribe?.();
          if (heartbeat) clearInterval(heartbeat);
          try {
            controller.close();
          } catch {
            /* 已经关了 */
          }
        },
        { once: true },
      );
    },
    cancel() {
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
    },
  });

  return new Response(stream, {
    headers: {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream; charset=utf-8",
    },
  });
}
