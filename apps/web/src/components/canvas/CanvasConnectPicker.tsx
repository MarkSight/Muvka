"use client";

/**
 * 瀑布流的连线入口：瀑布没有端口拖拽，卡片上的「连接到…」打开这个选择器。
 *
 * 数据通道：候选池与源节点由调用方 `InfiniteCanvas.tsx` 传入；选中后把 `canvasGraph.ts` 的
 *   `connectionPayload` 原样交回调用方，真正的写库仍由调用方已有的连线 mutation 完成。
 * 边界：合法性判定复用 `compatibleCreateKinds` + `connectionPayload`，与图视图端口拖拽同一套契约；
 *   本文件只读这份契约，不修改、不扩展它。
 * 状态：只有「筛选后无候选」的空态；加载与失败由调用方处理。
 * 响应式：浮层固定宽 256px（`w-64`），不随视口分档。
 * 动画：无。
 * 不变量：被 `CanvasVisualContract.test.tsx` 与 `InfiniteCanvasWaterfall.test.ts` 按源码文本扫描——
 *   不得出现带尺寸后缀的 shadow 或任意值 shadow；以 import 开头的行不得出现 query 层。
 */
import { useI18n } from "@/lib/i18n/provider";
import { useMemo, useState } from "react";
import { type CanvasNodeKind, compatibleCreateKinds, connectionPayload } from "./canvasGraph";

/** 一个可选目标；`refId` 是业务行 id，`id` 才是画布节点 id。 */
export interface CanvasConnectCandidate {
  id: string;
  kind: CanvasNodeKind;
  refId: string;
  title: string;
}

/** 连线的起点节点，形状与候选一致（都只带画布 id 与业务 refId）。 */
export interface CanvasConnectSource {
  id: string;
  kind: CanvasNodeKind;
  refId: string;
  title: string;
}

/** 选择器 props：源头 + 候选池 + 回调，全部由调用方受控。 */
export interface CanvasConnectPickerProps {
  source: CanvasConnectSource;
  /** 完整候选池（例如本集全部节点），收窄由本组件自己做。 */
  candidates: CanvasConnectCandidate[];
  /** 收到已判定合法的 payload（`connectionPayload` 的返回值），由调用方提交。 */
  onConnect: (payload: Record<string, unknown>) => void;
  onClose: () => void;
}

/**
 * 渲染连线选择器：只列合法目标，可按标题过滤，点一条即回调并（由调用方）关闭。
 *
 * 合法性双重判定：目标种类必须在 `compatibleCreateKinds` 里，且 `connectionPayload` 不能为 null；
 * 因此图视图拒绝的方向（如 asset → track）在这里也点不到。
 */
export function CanvasConnectPicker({
  source,
  candidates,
  onConnect,
  onClose,
}: CanvasConnectPickerProps) {
  const { t } = useI18n();
  const [keyword, setKeyword] = useState("");

  // 合法目标：排除自己，种类在允许集合内，且能产出连线 payload。
  const legalTargets = useMemo(() => {
    const allowedKinds = new Set(compatibleCreateKinds(source.kind));
    return candidates.filter(
      (candidate) =>
        candidate.id !== source.id &&
        allowedKinds.has(candidate.kind as ReturnType<typeof compatibleCreateKinds>[number]) &&
        connectionPayload(source, candidate) !== null,
    );
  }, [source, candidates]);

  const filtered = keyword.trim()
    ? legalTargets.filter((candidate) =>
        candidate.title.toLowerCase().includes(keyword.trim().toLowerCase()),
      )
    : legalTargets;

  return (
    <div
      data-testid="canvas-connect-picker"
      className="absolute z-40 w-64 space-y-2 rounded-xl border border-line bg-raised p-2 shadow-menu"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="truncate text-13 font-medium text-fg-heading" title={source.title}>
          {t.canvasConnectTo}
        </p>
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={onClose}
          aria-label={t.close}
          title={t.close}
        >
          ×
        </button>
      </div>
      <input
        className="input text-13"
        placeholder={t.canvasSearchPlaceholder}
        value={keyword}
        onChange={(event) => setKeyword(event.target.value)}
      />
      <div className="max-h-64 space-y-1 overflow-y-auto">
        {filtered.length === 0 && <p className="px-1 text-11 text-fg-subtle">{t.empty}</p>}
        {filtered.map((candidate) => {
          const payload = connectionPayload(source, candidate);
          return (
            <button
              key={candidate.id}
              type="button"
              className="btn-ghost btn-sm w-full justify-start truncate rounded-lg"
              onClick={() => payload && onConnect(payload)}
            >
              {candidate.title}
            </button>
          );
        })}
      </div>
    </div>
  );
}
