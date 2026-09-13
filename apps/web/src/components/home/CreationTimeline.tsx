"use client";

/**
 * Creation timeline (首页会话式生成与项目选择 D-006/D-025/D-011, T-E06-F07-037).
 *
 * Requests grouped with their candidate outputs (the parent assembles rows
 * via `creationTimelineModel.aggregateTimeline` / `timelineRequestViewModels`
 * and owns all fetching, D-012):
 *   - one card per request: frozen prompt snapshot, state, modality, created
 *     date and — when present — the D-006 lineage line;
 *   - partial failure renders the succeeded and failed groups side by side
 *     (D-006: 局部失败保留成功候选);
 *   - candidate cards delegate to CreationCandidateCard;
 *   - the list container is an aria-live polite region so state changes are
 *     announced (D-010);
 *   - the result grid is 3 columns at >=1440, 2 at >=1024, 1 below
 *     (geometry lives in creationHome.css, D-011);
 *   - no <video>/<img> element exists anywhere in the tree, so videos never
 *     autoplay in the list (D-011).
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

export interface CreationTimelineProps extends TimelineActionCallbacks {
  /** Parent-assembled requests with their grouped candidate outputs. */
  requests: readonly TimelineRequestWithOutputs[];
  hasMore?: boolean;
  loadMorePending?: boolean;
  onLoadMore?: () => void;
}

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

export function CreationTimeline(props: CreationTimelineProps) {
  const { t } = useI18n();
  const requests = timelineRequestViewModels(props.requests);

  return (
    <section
      className="creation-timeline"
      aria-label={t.creationTimelineHeading}
      data-creation-timeline="true"
    >
      {/* D-010: state changes inside the list are announced politely. */}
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
