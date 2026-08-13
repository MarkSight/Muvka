import type { EpisodeRevisionSnapshot } from "./episodeRevisionSerializer";

export interface EpisodeRevisionFieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface EpisodeRevisionRowChange {
  collection: string;
  id: string;
  fields?: EpisodeRevisionFieldChange[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface EpisodeRevisionDiff {
  added: EpisodeRevisionRowChange[];
  removed: EpisodeRevisionRowChange[];
  modified: EpisodeRevisionRowChange[];
  reordered: EpisodeRevisionRowChange[];
  referenceChanged: EpisodeRevisionRowChange[];
  opaque: string[];
}

const COLLECTIONS = [
  "workspaces",
  "storyboards",
  "storyboardAssets",
  "videoTracks",
  "videoTrackStoryboards",
  "videoTrackReferences",
] as const;
const REFERENCE_FIELDS = new Set([
  "trackId",
  "storyboardId",
  "videoTrackId",
  "assetId",
  "assetKind",
  "sourceKind",
  "sourceId",
  "role",
  "relatedAssetIds",
  "referenceAssetIds",
  "audioAssetIds",
]);

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function fields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => field !== "id" && !same(before[field], after[field]))
    .sort()
    .map((field) => ({ field, before: before[field], after: after[field] }));
}

/** Stable-id, field-level diff. Unknown top-level schema is retained as opaque. */
export function diffEpisodeRevisions(
  before: EpisodeRevisionSnapshot,
  after: EpisodeRevisionSnapshot,
): EpisodeRevisionDiff {
  const result: EpisodeRevisionDiff = {
    added: [],
    removed: [],
    modified: [],
    reordered: [],
    referenceChanged: [],
    opaque: [],
  };

  const knownRoot = new Set(["schemaVersion", "episode", ...COLLECTIONS]);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!knownRoot.has(key)) result.opaque.push(key);
  }
  if (before.schemaVersion !== after.schemaVersion) result.opaque.push("schemaVersion");

  const episodeChanges = fields(before.episode, after.episode);
  if (episodeChanges.length > 0) {
    result.modified.push({
      collection: "episode",
      id: String(after.episode.id ?? "episode"),
      fields: episodeChanges,
    });
  }

  for (const collection of COLLECTIONS) {
    const oldRows = new Map(before[collection].map((row) => [String(row.id), row]));
    const newRows = new Map(after[collection].map((row) => [String(row.id), row]));
    for (const [id, row] of newRows) {
      const old = oldRows.get(id);
      if (!old) {
        result.added.push({ collection, id, after: row });
        continue;
      }
      const changed = fields(old, row);
      const order = changed.filter((item) => item.field === "order");
      const references = changed.filter((item) => REFERENCE_FIELDS.has(item.field));
      const regular = changed.filter(
        (item) => item.field !== "order" && !REFERENCE_FIELDS.has(item.field),
      );
      if (order.length > 0) result.reordered.push({ collection, id, fields: order });
      if (references.length > 0)
        result.referenceChanged.push({ collection, id, fields: references });
      if (regular.length > 0) result.modified.push({ collection, id, fields: regular });
    }
    for (const [id, row] of oldRows) {
      if (!newRows.has(id)) result.removed.push({ collection, id, before: row });
    }
  }

  result.opaque = [...new Set(result.opaque)].sort();
  return result;
}
