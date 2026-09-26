"use client";

/**
 * 请求时间线的展示层：每个请求一张卡片，候选输出按分组渲染。
 *
 * owner：时间线 UI 的 owner；候选卡片本身归 `CreationCandidateCard`，取数与聚合归
 * `CreationHomeShell`（D-012），本组件不取数。
 * 数据来源：`requests` 是父级装配好的「请求 + 其输出行」；组件内用
 * `timelineRequestViewModels` 再排一次序（D-011 倒序），不解析服务端响应。
 * 状态集合：空列表给 `creationTimelineEmpty`；`isPartial` 的请求把成功与失败两组并排渲染
 * （D-006：局部失败保留成功候选）；有下一页时显示「加载更多」。没有 loading/error 态。
 * 响应式档位：结果网格 ≥1440 三列、≥1024 两列、更低一列，几何在 creationHome.css（D-011）；
 * 组件不判定档位。
 * 动画：树里没有任何 `<video>`/`<img>` 元素，列表不会自动播放视频（D-011）；本组件不产生动画。
 *
 * D-010：列表容器是 `aria-live="polite"` 区域，列表内的状态变化会被朗读。
 */

import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  CreationCandidateCard,
  type TimelineActionCallbacks,
  translateTimelineKey,
} from "./CreationCandidateCard";
import {
  type TimelineRequestView,
  type TimelineRequestWithOutputs,
  timelineRequestViewModels,
  timelineStateKey,
} from "./creationTimelineModel";
import { formatVersionDate } from "./mediaVersionFormat";

/** 时间线 props：父级装配的请求行 + 分页状态；动作回调继承 `TimelineActionCallbacks`。 */
export interface CreationTimelineProps extends TimelineActionCallbacks {
  /** 父级装配好的请求及其分组候选输出。 */
  requests: readonly TimelineRequestWithOutputs[];
  hasMore?: boolean;
  loadMorePending?: boolean;
  onLoadMore?: () => void;
}

/**
 * 单个请求的卡片：状态与日期表头、冻结的 prompt 快照、可选的 D-006 血缘行，
 * 以及候选输出——整体成功时一张平铺列表，`isPartial` 时拆成成功/失败两组。
 */
function RequestCard({
  request,
  actions,
}: {
  request: TimelineRequestView;
  actions: TimelineActionCallbacks;
}) {
  const { t } = useI18n();
  const date = formatVersionDate(request.createdAt);
  return (
    <article
      className="creation-timeline-request"
      data-request-id={request.id}
      data-request-state={request.state}
    >
      <header className="creation-timeline-request-head">
        <span className="creation-timeline-state" data-request-state-label={request.state}>
          {translateTimelineKey(t, timelineStateKey(request.state))}
        </span>
        <span className="creation-timeline-meta">
          {request.modality}
          {date ? ` · ${date}` : ""}
        </span>
        {request.isPartial && (
          <span className="creation-timeline-badge" data-badge="partial">
            {t.creationTimelinePartialNotice}
          </span>
        )}
      </header>

      <p className="creation-timeline-prompt break-words">{request.promptText}</p>

      {request.parentRequestId && (
        <p className="creation-timeline-lineage break-words" data-lineage="true">
          {interpolateMessage(t.creationTimelineLineage, { id: request.parentRequestId })}
          {request.operation ? ` · ${request.operation}` : ""}
        </p>
      )}

      {request.outputs.length > 0 &&
        (request.isPartial ? (
          <>
            {request.succeeded.length > 0 && (
              <section className="creation-timeline-group" data-output-group="succeeded">
                <p className="generation-composer-field-label">
                  {t.creationTimelineSucceededGroup}
                </p>
                <ul className="creation-timeline-candidates">
                  {request.succeeded.map((output) => (
                    <CreationCandidateCard
                      key={output.id}
                      request={request}
                      output={output}
                      {...actions}
                    />
                  ))}
                </ul>
              </section>
            )}
            {request.failed.length > 0 && (
              <section className="creation-timeline-group" data-output-group="failed">
                <p className="generation-composer-field-label">{t.creationTimelineFailedGroup}</p>
                <ul className="creation-timeline-candidates">
                  {request.failed.map((output) => (
                    <CreationCandidateCard
                      key={output.id}
                      request={request}
                      output={output}
                      {...actions}
                    />
                  ))}
                </ul>
              </section>
            )}
          </>
        ) : (
          <ul className="creation-timeline-candidates">
            {request.outputs.map((output) => (
              <CreationCandidateCard
                key={output.id}
                request={request}
                output={output}
                {...actions}
              />
            ))}
          </ul>
        ))}
    </article>
  );
}

/**
 * 渲染整条请求时间线：空态文案、请求卡片网格与「加载更多」。
 * 这里只做渲染与排序投影，删除/下载/派生等动作全部通过 props 回调交给 shell。
 */
export function CreationTimeline(props: CreationTimelineProps) {
  const { t } = useI18n();
  const requests = timelineRequestViewModels(props.requests);

  return (
    <section
      className="creation-timeline"
      aria-label={t.creationTimelineHeading}
      data-creation-timeline="true"
    >
      {/* D-010：列表内的状态变化用 polite 方式朗读。 */}
      <div className="creation-timeline-list" aria-live="polite" data-timeline-live="true">
        {requests.length === 0 ? (
          <p className="creation-timeline-empty" data-timeline-empty="true">
            {t.creationTimelineEmpty}
          </p>
        ) : (
          <div className="creation-timeline-grid" data-timeline-grid="true">
            {requests.map((request) => (
              <RequestCard key={request.id} request={request} actions={props} />
            ))}
          </div>
        )}
      </div>
      {props.hasMore && requests.length > 0 && (
        <button
          type="button"
          className="creation-timeline-load-more"
          data-timeline-load-more="true"
          disabled={props.loadMorePending === true}
          onClick={props.onLoadMore}
        >
          {t.creationTimelineLoadMore}
        </button>
      )}
    </section>
  );
}
