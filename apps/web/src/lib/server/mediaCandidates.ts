import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  mediaCandidates,
  storyboards,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { projectScopeIdForProject } from "./dataObjects/mediaVersionCommands.js";

/** Minimum db interface needed by internal helpers – compatible with both MarkArtLandDb and transaction clients. */
type MediaCandidatesDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;

export type TargetKind = "asset" | "derived_asset" | "storyboard" | "image_flow";
export type MediaKind = "image" | "audio" | "video";

interface RecordMediaCandidateInput {
  projectId: string;
  targetKind: TargetKind;
  targetId: string;
  mediaKind: MediaKind;
  filePath: string | null;
  state: string;
  errorReason?: string | null;
  prompt?: string | null;
  model?: string | null;
  select?: boolean;
  createdAt?: number;
}

interface SelectMediaCandidateInput {
  projectId: string;
  candidateId: string;
  selectedAt?: number;
}

export function recordMediaCandidate(db: MarkArtLandDb, input: RecordMediaCandidateInput) {
  const timestamp = input.createdAt ?? now();
  // D-022: every new write derives the scope projection from the owning
  // project's creation scope; the legacy projectId column stays compatible.
  const scopeId = projectScopeIdForProject(db, input.projectId);
  const row = {
    id: newId("mcd"),
    projectId: input.projectId,
    scopeId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    mediaKind: input.mediaKind,
    filePath: input.filePath,
    state: input.state,
    errorReason: input.errorReason ?? null,
    prompt: input.prompt ?? null,
    model: input.model ?? null,
    selected: input.select === true,
    createdAt: timestamp,
    selectedAt: input.select === true ? timestamp : null,
  };
  db.transaction((tx) => {
    if (row.selected) deselectTargetCandidates(tx, row);
    tx.insert(mediaCandidates).values(row).run();
    if (row.selected && row.filePath) applySelectedMediaPath(tx, row);
  });
  return row;
}

export function selectMediaCandidate(db: MarkArtLandDb, input: SelectMediaCandidateInput) {
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, input.candidateId),
        eq(mediaCandidates.projectId, input.projectId),
      ),
    )
    .get();
  if (!candidate) return { error: "candidate_not_found" as const };
  if (candidate.state !== "succeeded" || !candidate.filePath) {
    return { error: "candidate_not_selectable" as const };
  }
  if (candidate.selected) return { candidate };
  const selectedAt = input.selectedAt ?? now();
  db.transaction((tx) => {
    deselectTargetCandidates(tx, candidate);
    tx.update(mediaCandidates)
      .set({ selected: true, selectedAt })
      .where(eq(mediaCandidates.id, candidate.id))
      .run();
    applySelectedMediaPath(tx, { ...candidate, selected: true, selectedAt });
  });
  return { candidate: { ...candidate, selected: true, selectedAt } };
}

export function ensureMediaCandidatesBackfilled(db: MarkArtLandDb): void {
  for (const row of db.select().from(assets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(derivedAssets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "derived_asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.createdAt,
      });
    }
  }
  for (const row of db.select().from(storyboards).all()) {
    if (row.imagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.imagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
    if (row.audioPath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "audio",
        filePath: row.audioPath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(imageFlows).all()) {
    if (row.resultImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "image_flow",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.resultImagePath,
        createdAt: row.createdAt,
      });
    }
  }
}

function backfillSelectedCandidate(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    targetKind: TargetKind;
    targetId: string;
    mediaKind: MediaKind;
    filePath: string;
    createdAt: number;
  },
): void {
  const selected = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.selected, true),
      ),
    )
    .get();
  if (selected) return;

  const existing = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.filePath, input.filePath),
      ),
    )
    .get();
  const timestamp = input.createdAt || now();
  if (existing) {
    db.transaction((tx) => {
      deselectTargetCandidates(tx, input);
      tx.update(mediaCandidates)
        .set({ selected: true, selectedAt: timestamp })
        .where(eq(mediaCandidates.id, existing.id))
        .run();
    });
    return;
  }

  recordMediaCandidate(db, {
    ...input,
    state: "succeeded",
    select: true,
    createdAt: timestamp,
  });
}

function deselectTargetCandidates(
  db: MediaCandidatesDb,
  target: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
  },
): void {
  db.update(mediaCandidates)
    .set({ selected: false })
    .where(
      and(
        eq(mediaCandidates.projectId, target.projectId),
        eq(mediaCandidates.targetKind, target.targetKind),
        eq(mediaCandidates.targetId, target.targetId),
        eq(mediaCandidates.mediaKind, target.mediaKind),
      ),
    )
    .run();
}

function applySelectedMediaPath(
  db: MediaCandidatesDb,
  candidate: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
    filePath: string | null;
    selected?: boolean;
    selectedAt?: number | null;
  },
): void {
  const filePath = candidate.filePath;
  if (!filePath) return;
  if (candidate.targetKind === "asset" && candidate.mediaKind === "image") {
    db.update(assets)
      .set({ generatedImagePath: filePath, updatedAt: now() })
      .where(and(eq(assets.id, candidate.targetId), eq(assets.projectId, candidate.projectId)))
      .run();
  } else if (candidate.targetKind === "derived_asset" && candidate.mediaKind === "image") {
    db.update(derivedAssets)
      .set({ generatedImagePath: filePath })
      .where(
        and(
          eq(derivedAssets.id, candidate.targetId),
          eq(derivedAssets.projectId, candidate.projectId),
        ),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "image") {
    db.update(storyboards)
      .set({ imagePath: filePath, needsImageGeneration: false, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "audio") {
    db.update(storyboards)
      .set({ audioPath: filePath, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "image_flow" && candidate.mediaKind === "image") {
    db.update(imageFlows)
      .set({ resultImagePath: filePath })
      .where(
        and(eq(imageFlows.id, candidate.targetId), eq(imageFlows.projectId, candidate.projectId)),
      )
      .run();
  }
}
