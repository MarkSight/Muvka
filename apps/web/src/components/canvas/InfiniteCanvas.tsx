"use client";

import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Film,
  Image as ImageIcon,
  Maximize,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/*
 * Infinite canvas for one script episode. Nodes are a live view over the
 * episode's assets, storyboards, and video tracks; edges are the real
 * storyboard→asset and track→storyboard associations. Only node positions and
 * the viewport are persisted (per episode). Actions dispatch the same
 * generation/link workflows used elsewhere in the app.
 */

type NodeKind = "asset" | "derived" | "storyboard" | "track";

interface CanvasNode {
  id: string; // `${prefix}:${refId}`, prefix: as|da|sb|tr
  kind: NodeKind;
  refId: string;
  title: string;
  subtitle?: string;
  state: string;
  media: { kind: MediaKind; src: string | null };
  assetType?: string;
}

interface Edge {
  from: string;
  to: string;
}

interface XY {
  x: number;
  y: number;
}

const NODE_W = 168;
const COL_X: Record<"left" | "mid" | "right", number> = { left: 40, mid: 360, right: 680 };
const ROW_GAP = 60;

const prefixFor = (kind: NodeKind) =>
  kind === "asset" ? "as" : kind === "derived" ? "da" : kind === "storyboard" ? "sb" : "tr";

interface AssetRow {
  id: string;
  type: string;
  name: string;
  generationState: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  filePath: string | null;
}
interface DerivedRow {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  generationState: string;
  generatedImagePath: string | null;
}
interface StoryboardRow {
  id: string;
  sceneNo: number;
  order: number;
  visualPrompt: string;
  imagePath: string | null;
  generationState: string;
}
interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  assetKind?: string;
  order?: number;
}
interface TrackRow {
  id: string;
  order: number;
  state: string;
  selectedCandidateId: string | null;
  storyboardImagePath: string | null;
}
interface CandidateRow {
  id: string;
  trackId: string;
  filePath: string | null;
}
interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
}

export function InfiniteCanvas({
  projectId,
  episodeId,
  ratio,
}: {
  projectId: string;
  episodeId: string;
  ratio: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const surfaceRef = useRef<HTMLDivElement>(null);

  const ep = `scriptEpisodeId=${episodeId}`;
  const storyboards = useQuery({
    queryKey: ["canvas-storyboards", projectId, episodeId],
    queryFn: () =>
      api<{ storyboards: StoryboardRow[]; storyboardAssets: StoryboardAssetLink[] }>(
        `/api/projects/${projectId}/storyboards?${ep}`,
      ),
    refetchInterval: 4000,
  });
  const assetsQ = useQuery({
    queryKey: ["canvas-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: AssetRow[]; derivedAssets: DerivedRow[] }>(
        `/api/projects/${projectId}/assets?${ep}`,
      ),
    refetchInterval: 4000,
  });
  const tracksQ = useQuery({
    queryKey: ["canvas-tracks", projectId, episodeId],
    queryFn: () =>
      api<{
        tracks: TrackRow[];
        candidates: CandidateRow[];
        trackStoryboards: TrackStoryboardLink[];
      }>(`/api/projects/${projectId}/tracks?${ep}`),
    refetchInterval: 4000,
  });
  const layoutQ = useQuery({
    queryKey: ["canvas-layout", projectId, episodeId],
    queryFn: () =>
      api<{ layout: { positions?: Record<string, XY>; viewport?: ViewState } }>(
        `/api/projects/${projectId}/canvas/${episodeId}`,
      ),
  });

  const { nodes, edges, autoPos } = useMemo(() => {
    const nodes: CanvasNode[] = [];
    const candidateByTrack = new Map<string, CandidateRow>();
    for (const c of tracksQ.data?.candidates ?? []) candidateByTrack.set(c.trackId, c);

    for (const a of assetsQ.data?.assets ?? []) {
      nodes.push({
        id: `as:${a.id}`,
        kind: "asset",
        refId: a.id,
        title: a.name,
        subtitle: a.type,
        state: a.generationState,
        assetType: a.type,
        media: {
          kind: a.type === "clip" ? "video" : a.type === "audio" ? "audio" : "image",
          src:
            a.type === "clip" || a.type === "audio"
              ? a.filePath
              : (a.generatedImagePath ?? a.referenceImagePath),
        },
      });
    }
    for (const d of assetsQ.data?.derivedAssets ?? []) {
      nodes.push({
        id: `da:${d.id}`,
        kind: "derived",
        refId: d.id,
        title: d.name,
        subtitle: d.kind,
        state: d.generationState,
        media: { kind: "image", src: d.generatedImagePath },
      });
    }
    for (const s of storyboards.data?.storyboards ?? []) {
      nodes.push({
        id: `sb:${s.id}`,
        kind: "storyboard",
        refId: s.id,
        title: `${s.sceneNo}-${s.order + 1}`,
        subtitle: s.visualPrompt,
        state: s.generationState,
        media: { kind: "image", src: s.imagePath },
      });
    }
    for (const tr of tracksQ.data?.tracks ?? []) {
      const cand = tr.selectedCandidateId ? candidateByTrack.get(tr.id) : undefined;
      nodes.push({
        id: `tr:${tr.id}`,
        kind: "track",
        refId: tr.id,
        title: `#${tr.order + 1}`,
        state: tr.state,
        media: cand?.filePath
          ? { kind: "video", src: cand.filePath }
          : { kind: "image", src: tr.storyboardImagePath },
      });
    }

    const edges: Edge[] = [];
    const ids = new Set(nodes.map((n) => n.id));
    for (const l of storyboards.data?.storyboardAssets ?? []) {
      const to = `${l.assetKind === "derived_asset" ? "da" : "as"}:${l.assetId}`;
      if (ids.has(`sb:${l.storyboardId}`) && ids.has(to))
        edges.push({ from: to, to: `sb:${l.storyboardId}` });
    }
    for (const l of tracksQ.data?.trackStoryboards ?? []) {
      if (ids.has(`tr:${l.videoTrackId}`) && ids.has(`sb:${l.storyboardId}`))
        edges.push({ from: `sb:${l.storyboardId}`, to: `tr:${l.videoTrackId}` });
    }

    // Auto-layout: assets/derived left, storyboards middle, tracks right.
    const autoPos: Record<string, XY> = {};
    const colY: Record<string, number> = { left: 40, mid: 40, right: 40 };
    const nodeH = NODE_W * aspectH(ratio) + 64;
    for (const n of nodes) {
      const col = n.kind === "storyboard" ? "mid" : n.kind === "track" ? "right" : "left";
      autoPos[n.id] = { x: COL_X[col], y: colY[col] ?? 40 };
      colY[col] = (colY[col] ?? 40) + nodeH + ROW_GAP;
    }
    return { nodes, edges, autoPos };
  }, [assetsQ.data, storyboards.data, tracksQ.data, ratio]);

  const saved = layoutQ.data?.layout?.positions ?? {};
  const [overrides, setOverrides] = useState<Record<string, XY>>({});
  const posOf = useCallback(
    (id: string): XY => overrides[id] ?? saved[id] ?? autoPos[id] ?? { x: 40, y: 40 },
    [overrides, saved, autoPos],
  );

  /* ── viewport ─────────────────────────────────────────────────────────── */
  const [view, setView] = useState<ViewState>({ x: 0, y: 0, scale: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const seeded = useRef(false);
  useEffect(() => {
    if (!seeded.current && layoutQ.data) {
      const v = layoutQ.data.layout?.viewport;
      if (v) setView(v);
      seeded.current = true;
    }
  }, [layoutQ.data]);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const persist = useCallback(
    (positions: Record<string, XY>, viewport: ViewState) => {
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        api(`/api/projects/${projectId}/canvas/${episodeId}`, {
          method: "PUT",
          json: { layout: { positions, viewport } },
        }).catch(() => {});
      }, 600);
    },
    [projectId, episodeId],
  );

  const screenToWorld = useCallback((clientX: number, clientY: number): XY => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    const left = rect?.left ?? 0;
    const top = rect?.top ?? 0;
    return { x: (clientX - left - v.x) / v.scale, y: (clientY - top - v.y) / v.scale };
  }, []);

  /* ── interactions: pan / drag / connect ──────────────────────────────── */
  const [selected, setSelected] = useState<string | null>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [pointer, setPointer] = useState<XY | null>(null);
  const hoverRef = useRef<string | null>(null);

  const startPan = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const start = { x: e.clientX, y: e.clientY };
    const base = { ...viewRef.current };
    setSelected(null);
    const move = (ev: MouseEvent) =>
      setView({ ...base, x: base.x + (ev.clientX - start.x), y: base.y + (ev.clientY - start.y) });
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      persist(
        { ...saved, ...overrides },
        { ...base, x: base.x + (ev.clientX - start.x), y: base.y + (ev.clientY - start.y) },
      );
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const startDrag = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setSelected(id);
    const startWorld = screenToWorld(e.clientX, e.clientY);
    const origin = posOf(id);
    const off = { x: startWorld.x - origin.x, y: startWorld.y - origin.y };
    let latest = origin;
    const move = (ev: MouseEvent) => {
      const w = screenToWorld(ev.clientX, ev.clientY);
      latest = { x: w.x - off.x, y: w.y - off.y };
      setOverrides((p) => ({ ...p, [id]: latest }));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setOverrides((p) => {
        const merged = { ...saved, ...p, [id]: latest };
        persist(merged, viewRef.current);
        return p;
      });
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const startConnect = (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    setConnectFrom(id);
    setPointer(screenToWorld(e.clientX, e.clientY));
    const move = (ev: MouseEvent) => setPointer(screenToWorld(ev.clientX, ev.clientY));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      const target = hoverRef.current;
      if (target && target !== id) tryLink(id, target);
      setConnectFrom(null);
      setPointer(null);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const onWheel = (e: React.WheelEvent) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    const sx = e.clientX - (rect?.left ?? 0);
    const sy = e.clientY - (rect?.top ?? 0);
    const v = viewRef.current;
    const scale = Math.min(2, Math.max(0.2, v.scale * (1 - e.deltaY * 0.0012)));
    const wx = (sx - v.x) / v.scale;
    const wy = (sy - v.y) / v.scale;
    setView({ scale, x: sx - wx * scale, y: sy - wy * scale });
  };

  const fitView = () => {
    if (nodes.length === 0) return setView({ x: 0, y: 0, scale: 1 });
    const nodeH = NODE_W * aspectH(ratio) + 64;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const n of nodes) {
      const p = posOf(n.id);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + NODE_W);
      maxY = Math.max(maxY, p.y + nodeH);
    }
    const rect = surfaceRef.current?.getBoundingClientRect();
    const cw = rect?.width ?? 800;
    const ch = rect?.height ?? 600;
    const scale = Math.min(
      1,
      Math.max(0.2, Math.min(cw / (maxX - minX + 80), ch / (maxY - minY + 80))),
    );
    setView({ scale, x: 40 - minX * scale, y: 40 - minY * scale });
  };

  /* ── actions ──────────────────────────────────────────────────────────── */
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["canvas-storyboards", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-assets", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-tracks", projectId, episodeId] });
  };

  const generate = useMutation({
    mutationFn: (node: CanvasNode) => {
      if (node.kind === "storyboard")
        return api(`/api/projects/${projectId}/storyboards/generate`, {
          method: "POST",
          json: { storyboardIds: [node.refId] },
        });
      if (node.kind === "track")
        return api(`/api/projects/${projectId}/tracks/generate`, {
          method: "POST",
          json: { trackIds: [node.refId] },
        });
      return api(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json:
          node.kind === "derived"
            ? { assetIds: [], derivedAssetIds: [node.refId] }
            : { assetIds: [node.refId] },
      });
    },
    onSuccess: invalidate,
  });

  const createAsset = useMutation({
    mutationFn: (input: { type: string; name: string; prompt: string }) =>
      api(`/api/projects/${projectId}/assets`, {
        method: "POST",
        json: { ...input, scriptEpisodeId: episodeId },
      }),
    onSuccess: invalidate,
  });

  const link = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "POST", json: body }),
    onSuccess: invalidate,
  });
  const unlink = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "DELETE", json: body }),
    onSuccess: invalidate,
  });
  const reorderLinks = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "PATCH", json: body }),
    onSuccess: invalidate,
  });

  const storyboardLinks = useMemo(() => {
    const byBoard = new Map<string, StoryboardAssetLink[]>();
    for (const link of storyboards.data?.storyboardAssets ?? []) {
      byBoard.set(link.storyboardId, [...(byBoard.get(link.storyboardId) ?? []), link]);
    }
    for (const [key, value] of byBoard.entries()) {
      byBoard.set(
        key,
        [...value].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
      );
    }
    return byBoard;
  }, [storyboards.data]);

  function tryLink(fromId: string, toId: string) {
    const a = parseId(fromId);
    const b = parseId(toId);
    const [sb, other] = a.prefix === "sb" ? [a, b] : b.prefix === "sb" ? [b, a] : [null, null];
    if (sb && other && (other.prefix === "as" || other.prefix === "da")) {
      link.mutate({
        type: "storyboard_asset",
        storyboardId: sb.refId,
        assetId: other.refId,
        assetKind: other.prefix === "da" ? "derived_asset" : "asset",
      });
      return;
    }
    const [tr, board] = a.prefix === "tr" ? [a, b] : b.prefix === "tr" ? [b, a] : [null, null];
    if (tr && board && board.prefix === "sb") {
      link.mutate({ type: "track_storyboard", videoTrackId: tr.refId, storyboardId: board.refId });
    }
  }

  const nodeH = NODE_W * aspectH(ratio) + 64;
  const center = (id: string): XY => {
    const p = posOf(id);
    return { x: p.x + NODE_W / 2, y: p.y + nodeH / 2 };
  };
  const busy = generate.isPending || createAsset.isPending || link.isPending;
  const nodeById = new Map(nodes.map((node) => [node.id, node]));

  return (
    <div className="relative h-full w-full overflow-hidden rounded-lg border border-edge bg-surface">
      {/* toolbar */}
      <div className="absolute right-3 top-3 z-20 flex items-center gap-2">
        <NewAssetButton onCreate={(v) => createAsset.mutate(v)} disabled={busy} />
        <button
          type="button"
          className="btn-ghost bg-panel px-2 py-1.5 text-xs"
          onClick={fitView}
          title={t.fitView}
        >
          <Maximize size={14} />
        </button>
      </div>
      {connectFrom && (
        <div className="absolute left-3 top-3 z-20 rounded-md bg-panel px-2 py-1 text-[11px] text-zinc-400">
          {t.connectHint}
        </div>
      )}
      {nodes.length === 0 && (
        <p className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 px-6 text-center text-sm text-zinc-500">
          {t.canvasEmpty}
        </p>
      )}

      {/* pannable surface */}
      <div
        ref={surfaceRef}
        className="h-full w-full cursor-grab active:cursor-grabbing"
        onMouseDown={startPan}
        onWheel={onWheel}
      >
        <div
          className="relative h-full w-full origin-top-left"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        >
          {/* edges */}
          <svg
            className="pointer-events-none absolute left-0 top-0 overflow-visible"
            width={1}
            height={1}
            aria-hidden="true"
          >
            {edges.map((e) => {
              const a = center(e.from);
              const b = center(e.to);
              return (
                <line
                  key={`${e.from}->${e.to}`}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  className="stroke-accent"
                  strokeWidth={2}
                  strokeOpacity={0.5}
                />
              );
            })}
            {connectFrom && pointer && (
              <line
                x1={center(connectFrom).x}
                y1={center(connectFrom).y}
                x2={pointer.x}
                y2={pointer.y}
                className="stroke-accent"
                strokeWidth={2}
                strokeDasharray="5 4"
              />
            )}
          </svg>

          {/* nodes */}
          {nodes.map((node) => {
            const p = posOf(node.id);
            return (
              <div
                key={node.id}
                className={`absolute select-none rounded-md border bg-panel shadow-sm ${
                  selected === node.id ? "border-accent" : "border-edge"
                }`}
                style={{ left: p.x, top: p.y, width: NODE_W }}
                onMouseEnter={() => {
                  hoverRef.current = node.id;
                }}
                onMouseLeave={() => {
                  if (hoverRef.current === node.id) hoverRef.current = null;
                }}
                onMouseDown={(e) => startDrag(e, node.id)}
              >
                <div className="flex items-center gap-1 px-2 py-1">
                  <NodeKindDot kind={node.kind} />
                  <span
                    className="flex-1 truncate text-xs font-medium text-white"
                    title={node.subtitle}
                  >
                    {node.title}
                  </span>
                </div>
                <MediaPreview
                  projectId={projectId}
                  src={node.media.src}
                  kind={node.media.kind}
                  ratio={ratio}
                  state={node.state}
                  alt={node.title}
                  className="w-full rounded-none border-x-0"
                />
                {selected === node.id && (
                  <div className="space-y-1 px-2 py-1">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        className="btn-ghost flex-1 justify-center px-1 py-1 text-[11px]"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          generate.mutate(node);
                        }}
                      >
                        {node.kind === "track" ? (
                          <Film size={12} />
                        ) : node.media.src ? (
                          <RefreshCw size={12} />
                        ) : (
                          <ImageIcon size={12} />
                        )}
                        {node.kind === "track"
                          ? t.generateVideo
                          : node.media.src
                            ? t.repaint
                            : t.generateImage}
                      </button>
                    </div>
                    {node.kind === "storyboard" && (
                      <StoryboardAssetLinks
                        links={storyboardLinks.get(node.refId) ?? []}
                        nodeById={nodeById}
                        busy={unlink.isPending || reorderLinks.isPending}
                        onRemove={(assetId, assetKind) =>
                          unlink.mutate({
                            type: "storyboard_asset",
                            storyboardId: node.refId,
                            assetId,
                            assetKind,
                          })
                        }
                        onReorder={(refs) =>
                          reorderLinks.mutate({
                            type: "storyboard_asset_order",
                            storyboardId: node.refId,
                            refs,
                          })
                        }
                      />
                    )}
                  </div>
                )}
                {/* connect handle */}
                <button
                  type="button"
                  aria-label={t.connect}
                  title={t.connect}
                  className="absolute -right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border border-panel bg-accent hover:scale-125"
                  onMouseDown={(e) => startConnect(e, node.id)}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function StoryboardAssetLinks({
  links,
  nodeById,
  busy,
  onRemove,
  onReorder,
}: {
  links: StoryboardAssetLink[];
  nodeById: Map<string, CanvasNode>;
  busy: boolean;
  onRemove: (assetId: string, assetKind: "asset" | "derived_asset") => void;
  onReorder: (refs: { assetId: string; assetKind: "asset" | "derived_asset" }[]) => void;
}) {
  if (links.length === 0) return null;
  const refs = links.map((link) => ({
    assetId: link.assetId,
    assetKind: link.assetKind === "derived_asset" ? ("derived_asset" as const) : ("asset" as const),
  }));
  const move = (from: number, to: number) => {
    const next = [...refs];
    const item = next[from];
    if (!item || to < 0 || to >= next.length) return;
    next.splice(from, 1);
    next.splice(to, 0, item);
    onReorder(next);
  };
  return (
    <div className="space-y-1 border-t border-edge pt-1">
      {links.map((link, index) => {
        const kind = link.assetKind === "derived_asset" ? "derived_asset" : "asset";
        const nodeId = `${kind === "derived_asset" ? "da" : "as"}:${link.assetId}`;
        const label = nodeById.get(nodeId)?.title ?? link.assetId;
        return (
          <div key={`${kind}:${link.assetId}`} className="flex items-center gap-1 text-[11px]">
            <span className="min-w-0 flex-1 truncate text-zinc-400" title={label}>
              {index + 1}. {label}
            </span>
            <button
              type="button"
              className="btn-ghost p-0.5"
              disabled={busy || index === 0}
              onClick={(e) => {
                e.stopPropagation();
                move(index, index - 1);
              }}
            >
              <ArrowUp size={10} />
            </button>
            <button
              type="button"
              className="btn-ghost p-0.5"
              disabled={busy || index === links.length - 1}
              onClick={(e) => {
                e.stopPropagation();
                move(index, index + 1);
              }}
            >
              <ArrowDown size={10} />
            </button>
            <button
              type="button"
              className="btn-ghost p-0.5 text-red-300"
              disabled={busy}
              onClick={(e) => {
                e.stopPropagation();
                onRemove(link.assetId, kind);
              }}
            >
              <X size={10} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

interface ViewState {
  x: number;
  y: number;
  scale: number;
}

function parseId(id: string): { prefix: string; refId: string } {
  const i = id.indexOf(":");
  return { prefix: id.slice(0, i), refId: id.slice(i + 1) };
}

function aspectH(ratio: string): number {
  const [w, h] = ratio.split(":").map(Number);
  return w && h && w > 0 && h > 0 ? h / w : 16 / 9;
}

function NodeKindDot({ kind }: { kind: NodeKind }) {
  const color =
    kind === "storyboard"
      ? "bg-emerald-500"
      : kind === "track"
        ? "bg-blue-500"
        : kind === "derived"
          ? "bg-amber-500"
          : "bg-accent";
  return <span className={`h-2 w-2 shrink-0 rounded-full ${color}`} />;
}

function NewAssetButton({
  onCreate,
  disabled,
}: {
  onCreate: (v: { type: string; name: string; prompt: string }) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [type, setType] = useState("character");
  const [prompt, setPrompt] = useState("");
  return (
    <div className="relative">
      <button
        type="button"
        className="btn px-2 py-1.5 text-xs"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Plus size={14} />
        {t.newAsset}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-56 space-y-2 rounded-md border border-edge bg-panel p-2 shadow-lg">
          <input
            className="input"
            placeholder={t.projectName}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
            {["character", "scene", "prop", "clip", "audio"].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <input
            className="input"
            placeholder="Prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <button
            type="button"
            className="btn w-full justify-center"
            disabled={!name}
            onClick={() => {
              onCreate({ type, name, prompt });
              setName("");
              setPrompt("");
              setOpen(false);
            }}
          >
            {t.create}
          </button>
        </div>
      )}
    </div>
  );
}
