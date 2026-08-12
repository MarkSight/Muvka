import {
  type MarkArtLandDb,
  episodeRevisionHeads,
  versionSnapshots,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { diffEpisodeRevisions } from "./episodeRevisionDiff";
import {
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
  serializeEpisodeRevision,
} from "./episodeRevisionSerializer";
import { pruneEpisodeRevisionSnapshots } from "./episodeRevisionRetention";
import { domainFailure, domainSuccess } from "./dataObjects/contracts";

export type EpisodeRevisionSnapshotReason = "save_point" | "bulk_edit" | "restore";

export type EpisodeRevisionTransactionDb = Pick<
  MarkArtLandDb,
  "select" | "insert" | "update" | "delete"
>;

function currentHead(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
) {
  return db
    .select()
    .from(episodeRevisionHeads)
    .where(
      and(
        eq(episodeRevisionHeads.projectId, projectId),
        eq(episodeRevisionHeads.episodeId, episodeId),
      ),
    )
    .get();
}

function conflict(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
  currentVersion: number,
) {
  const latest = db
    .select({ snapshot: versionSnapshots.snapshot })
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .orderBy(desc(versionSnapshots.version))
    .get();
  const saved = latest ? parseEpisodeRevisionSnapshot(latest.snapshot) : null;
  const current = serializeEpisodeRevision(db, projectId, episodeId);
  return domainFailure("version_conflict", "Episode changed after it was loaded", {
    retryable: true,
    details: {
      currentVersion,
      diffHint: saved && current ? diffEpisodeRevisions(saved, current) : null,
    },
  });
}

/** Read-only CAS check used by no-op batch commands. */
export function checkEpisodeRevisionVersion(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  episodeId: string,
  expectedVersion?: number,
) {
  if (
    expectedVersion !== undefined &&
    (!Number.isInteger(expectedVersion) || expectedVersion < 0)
  ) {
    return domainFailure("invalid_input", "expectedVersion must be a non-negative integer");
  }
  const version = currentHead(db, projectId, episodeId)?.version ?? 0;
  if (expectedVersion !== undefined && version !== expectedVersion) {
    return conflict(db, projectId, episodeId, version);
  }
  return domainSuccess(
    {
      consistency: expectedVersion === undefined ? "server_authoritative" : "expected_version",
    },
    [],
    { version },
  );
}

/**
 * Save the current aggregate inside a caller-owned transaction immediately
 * before its authored mutation. A later thrown write error rolls back this
 * snapshot and the revision head together with that mutation.
 */
export function snapshotEpisodeBeforeMutation(
  db: EpisodeRevisionTransactionDb,
  projectId: string,
  episodeId: string,
  input: {
    reason: EpisodeRevisionSnapshotReason;
    expectedVersion?: number;
    note?: string;
  },
) {
  if (input.note !== undefined && typeof input.note !== "string")
    return domainFailure("invalid_input", "note must be a string");
  if (input.note !== undefined && input.note.length > 200)
    return domainFailure("invalid_input", "note must not exceed 200 characters");

  const transactionalDb = db as MarkArtLandDb;
  const snapshot = serializeEpisodeRevision(transactionalDb, projectId, episodeId);
  if (!snapshot) return domainFailure("not_found", "Episode not found");

  const checked = checkEpisodeRevisionVersion(
    transactionalDb,
    projectId,
    episodeId,
    input.expectedVersion,
  );
  if (!checked.ok) return checked;
  const head = currentHead(transactionalDb, projectId, episodeId);
  const currentVersion = checked.version ?? 0;
  const nextVersion = currentVersion + 1;
  if (head) {
    const updated = db
      .update(episodeRevisionHeads)
      .set({ version: nextVersion, updatedAt: now() })
      .where(
        and(
          eq(episodeRevisionHeads.id, head.id),
          eq(episodeRevisionHeads.version, currentVersion),
        ),
      )
      .run();
    if (updated.changes !== 1)
      return conflict(transactionalDb, projectId, episodeId, currentVersion);
  } else {
    const inserted = db
      .insert(episodeRevisionHeads)
      .values({
        id: newId("erh"),
        projectId,
        episodeId,
        version: nextVersion,
        updatedAt: now(),
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes !== 1)
      return conflict(
        transactionalDb,
        projectId,
        episodeId,
        currentHead(transactionalDb, projectId, episodeId)?.version ?? currentVersion,
      );
  }

  db.insert(versionSnapshots)
    .values({
      id: newId("ver"),
      projectId,
      objectKind: episodeRevisionObjectKind(episodeId),
      objectId: episodeId,
      version: currentVersion,
      snapshot: JSON.stringify(snapshot),
      note: input.note ?? "",
      createdAt: now(),
    })
    .run();
  pruneEpisodeRevisionSnapshots(transactionalDb, projectId, episodeId);
  return domainSuccess(
    {
      snapshotVersion: currentVersion,
      reason: input.reason,
      consistency:
        input.expectedVersion === undefined ? "server_authoritative" : "expected_version",
    },
    [projectChange("episode_revision", { projectId, scriptEpisodeId: episodeId })],
    { version: nextVersion },
  );
}
