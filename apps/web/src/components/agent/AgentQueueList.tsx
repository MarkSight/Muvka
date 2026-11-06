/**
 * 输入框顶部的排队列表：回合运行期间追加的原话，逐条可「引导」「取回编辑」「移出排队」（设计 D-1006）。
 *
 * 数据通道：条目来自 `useAgentQueue` 的服务端投影；本组件只渲染并把动作转给调用方，不持有状态。
 * 状态：排队（时钟图标）、已标引导（转折箭头、强调色）；空闲且有排队（失败 / 重启遗留）时显示
 * 未发送说明与「立即发送」，此时不再提供「引导」。没有条目时不渲染。
 * 颜色全部走语义 token，Dark / Light 自动成立；列表最大高 160px 内部滚动，正文两行截断。
 */
import { useI18n } from "@/lib/i18n/provider";
import { Clock, CornerDownRight, Pencil, X } from "lucide-react";
import type { QueuedInputView } from "./useAgentQueue";

export function AgentQueueList({
  items,
  turnActive,
  onSteer,
  onEdit,
  onRemove,
  onSendNow,
}: {
  items: QueuedInputView[];
  /** 服务端有活动轮次；为假表示这些排队是遗留的，需要用户确认后发送。 */
  turnActive: boolean;
  onSteer: (id: string) => void;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onSendNow: () => void;
}) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <div className="space-y-1" data-agent-queue-list>
      <p className="text-11 uppercase tracking-wide text-fg-subtle">{t.agentQueueTitle}</p>
      {!turnActive && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-12 text-fg-muted">{t.agentQueueWaitingIdle}</span>
          <button type="button" className="btn-secondary btn-xs" onClick={onSendNow}>
            {t.agentQueueSendNow}
          </button>
        </div>
      )}
      <ul className="max-h-40 space-y-1 overflow-y-auto">
        {items.map((item) => (
          <li
            key={item.id}
            className="flex items-start gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-13"
          >
            {item.steer ? (
              <CornerDownRight size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden />
            ) : (
              <Clock size={14} className="mt-0.5 shrink-0 text-fg-subtle" aria-hidden />
            )}
            <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-fg">
              {item.text}
            </span>
            <span className="flex shrink-0 items-center gap-0.5">
              {turnActive && !item.steer && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  title={t.agentQueueSteerHint}
                  onClick={() => onSteer(item.id)}
                >
                  {t.agentQueueSteer}
                </button>
              )}
              <button
                type="button"
                className="btn-ghost btn-xs p-1"
                title={t.agentQueueEdit}
                aria-label={t.agentQueueEdit}
                onClick={() => onEdit(item.id)}
              >
                <Pencil size={12} />
              </button>
              <button
                type="button"
                className="btn-ghost btn-xs p-1"
                title={t.agentQueueRemove}
                aria-label={t.agentQueueRemove}
                onClick={() => onRemove(item.id)}
              >
                <X size={12} />
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
