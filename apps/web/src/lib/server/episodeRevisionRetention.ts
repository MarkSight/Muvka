import { type MarkArtLandDb, versionSnapshots } from "@markartland/db";
import { and, asc, eq } from "drizzle-orm";
import { episodeRevisionObjectKind } from "./episodeRevisionSerializer";

/** Named snapshots are unlimited; only empty-note automatic snapshots rotate. */
export const EPISODE_AUTOMATIC_SNAPSHOT_LIMIT = 50;

export function pruneEpisodeRevisionSnapshots(
  db: Pick<MarkArtLandDb, "select" | "delete">,
  projectId: string,
  episodeId: string,
  keepAutomatic = EPISODE_AUTOMATIC_SNAPSHOT_LIMIT,
): number {
  if (!Number.isInteger(keepAutomatic) || keepAutomatic < 0) {
    throw new RangeError("keepAutomatic must be a non-negative integer");
  }
  const automatic = db
    .select({ id: versionSnapshots.id, note: versionSnapshots.note })
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
        eq(versionSnapshots.objectId, episodeId),
      ),
    )
    .orderBy(asc(versionSnapshots.createdAt), asc(versionSnapshots.id))
    .all()
    .filter((row) => row.note.trim().length === 0);
  const overflow = automatic.slice(0, automatic.length - keepAutomatic);
  for (const row of overflow)
    db.delete(versionSnapshots).where(eq(versionSnapshots.id, row.id)).run();
  return overflow.length;
}
