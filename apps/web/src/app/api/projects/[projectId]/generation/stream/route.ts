/**
 * 项目级生成流 SSE 多路复用通道：一条连接覆盖项目里所有进行中的长文本生成，面板、画布与任务行共用。
 *
 * 数据通道：任务 worker / agent 文档桥 → `generationStream` 进程内注册表 → 本路由 → 前端生成流提供者
 * （`lib/client/generationStream.tsx`）。
 * 事件顺序：连接后先发一条 `snapshot`（当前全部活动流的快照），之后是 `generation` 事件与 25 秒一次的
 * 心跳 `ping`。`generation` 事件内部顺序固定为 `started → delta/item… → done | error`，每条都带流 key；
 * `started` 在生成开始时发出，不等首个 token——前端据此立刻显示「生成中」，不必等正文。
 * 消费方重连：先按 `snapshot` 补齐已生成内容，再 tail 后续增量；数据库仍是事实来源，注册表只是尽力而为
 * 的实时反馈，终态流只保留 30 秒即清掉。
 * 边界：只转发进程内事件，不持久化、不补发历史；多进程部署时各进程只看到自己的流。
 * 不变量：必须先订阅再取快照，否则两条动作之间产生的增量会丢（见 `start` 里的注释）。
 */
import { generationStream } from "@/lib/server/generationStream";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/** 强制每次请求都进 handler：SSE 不能被静态化或缓存。 */
export const dynamic = "force-dynamic";
/** 单条连接的最长存活时间，单位秒；到点由平台关闭，客户端按需重连。 */
export const maxDuration = 600;

/**
 * 建立项目生成流 SSE 连接。
 *
 * 鉴权：`requireProject`，不可见即 404；订阅本身也按 `projectId` 分通道，不会收到别的项目的流。
 * 输入：无请求体与查询参数。
 * 输出：`text/event-stream`；事件与顺序见文件头。
 * 副作用：订阅进程内注册表并启动心跳，断开时退订、清定时器；不写库、不产任务。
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
          /* 流已关闭 */
        }
      };
      // 心跳间隔 25_000 ms，只为保活。
      heartbeat = setInterval(() => send("ping", { t: Date.now() }), 25_000);
      unsubscribe = generationStream.subscribe(projectId, (event) => send("generation", event));
      // 先订阅再取同步快照：JavaScript 不会在这两次调用之间插入生产方，因此没有事件会落进
      // 「旧快照 / 新订阅」之间的缝隙。
      send("snapshot", { streams: generationStream.snapshot(projectId) });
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
