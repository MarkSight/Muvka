import {
  type DbTransaction,
  type MarkArtLandDb,
  episodeProductionWorkspaces,
  projects,
  scriptEpisodes,
  scriptWorkspaces,
  versionSnapshots,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import {
  applyEpisodeContinuityDefaults,
  resolveEpisodeContinuityDefaults,
} from "./scriptEpisodeCommands";

interface SaveWorkspaceInput {
  kind: string;
  content: string;
  structured?: Record<string, unknown>;
  note?: string;
}

interface SaveScriptEpisodeInput {
  id?: string;
  episode: number;
  name: string;
  content: string;
  structured?: Record<string, unknown>;
  note?: string;
}

interface SaveEpisodeWorkspaceInput extends SaveWorkspaceInput {
  scriptEpisodeId: string;
}

function projectIdFrom(context: OperationContext): string | DomainFailure {
  const projectId = context.projectId?.trim();
  return projectId || domainFailure("invalid_input", "projectId is required", { retryable: false });
}

function versionConflict(currentVersion: number): DomainFailure {
  return domainFailure("version_conflict", "The document changed after it was loaded", {
    retryable: true,
    details: { currentVersion },
  });
}

function invalidExistingVersion(
  context: OperationContext,
  currentVersion: number,
): DomainFailure | null {
  if (context.expectedVersion === undefined) {
    return domainFailure("invalid_input", "expectedVersion is required for an existing document", {
      retryable: false,
      details: { currentVersion },
    });
  }
  return context.expectedVersion === currentVersion ? null : versionConflict(currentVersion);
}

function sameStructured(
  current: Record<string, unknown>,
  next: Record<string, unknown> | undefined,
): boolean {
  return next === undefined || JSON.stringify(current) === JSON.stringify(next);
}

function projectExists(db: MarkArtLandDb | DbTransaction, projectId: string): boolean {
  return Boolean(
    db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get(),
  );
}

export function saveScriptWorkspace(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SaveWorkspaceInput,
): DomainResult<typeof scriptWorkspaces.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  if (!input.kind.trim()) return domainFailure("invalid_input", "workspace kind is required");
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const current = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, input.kind)))
    .get();

  if (!current) {
    const row = {
      id: newId("sws"),
      projectId,
      kind: input.kind,
      content: input.content,
      structured: input.structured ?? {},
      version: 0,
      updatedAt: now(),
    };
    db.insert(scriptWorkspaces).values(row).run();
    return domainSuccess(
      row,
      [projectChange("script_workspace", { projectId, workspaceKind: input.kind })],
      {
        version: 0,
      },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (current.content === input.content && sameStructured(current.structured, input.structured)) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(scriptWorkspaces)
      .set({
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(
        and(eq(scriptWorkspaces.id, current.id), eq(scriptWorkspaces.version, current.version)),
      )
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      tx.insert(versionSnapshots)
        .values({
          id: newId("ver"),
          projectId,
          objectKind: `workspace:${input.kind}`,
          objectId: current.id,
          version: current.version,
          snapshot: JSON.stringify({ content: current.content, structured: current.structured }),
          note: input.note ?? "",
          createdAt: updatedAt,
        })
        .run();
    }
    const value = tx
      .select()
      .from(scriptWorkspaces)
      .where(eq(scriptWorkspaces.id, current.id))
      .get();
    if (!value) throw new Error("Script workspace disappeared after update");
    return domainSuccess(
      value,
      [projectChange("script_workspace", { projectId, workspaceKind: input.kind })],
      { version: value.version },
    );
  });
}

export function saveScriptEpisode(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  input: SaveScriptEpisodeInput,
): DomainResult<typeof scriptEpisodes.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  if (!Number.isInteger(input.episode) || input.episode < 1) {
    return domainFailure("invalid_input", "episode must be a positive integer");
  }
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const current = input.id
    ? db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, input.id)).get()
    : undefined;
  if (current && current.projectId !== projectId)
    return domainFailure("not_found", "Episode not found");

  if (!current) {
    // D-016: a newly created episode inherits the continuity settings of the
    // owning project's scenario instead of the raw schema default. The save
    // input carries no continuity fields, so the scenario default always wins
    // here; the update branch below never rewrites an existing row.
    const continuity = applyEpisodeContinuityDefaults(
      {},
      resolveEpisodeContinuityDefaults(db, projectId),
    );
    const row = {
      id: input.id ?? newId("sep"),
      projectId,
      episode: input.episode,
      name: input.name,
      content: input.content,
      structured: input.structured ?? {},
      extractState: "idle",
      errorReason: null,
      continuityPolicy: continuity.policy,
      continuityEnforcement: continuity.enforcement,
      version: 0,
      createdAt: now(),
      updatedAt: now(),
    };
    db.insert(scriptEpisodes).values(row).run();
    const value = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, row.id)).get();
    if (!value) throw new Error("Script episode disappeared after create");
    return domainSuccess(
      value,
      [projectChange("script_episodes", { projectId, objectId: row.id })],
      {
        version: 0,
      },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (
    current.episode === input.episode &&
    current.name === input.name &&
    current.content === input.content &&
    sameStructured(current.structured, input.structured)
  ) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(scriptEpisodes)
      .set({
        episode: input.episode,
        name: input.name,
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(and(eq(scriptEpisodes.id, current.id), eq(scriptEpisodes.version, current.version)))
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      tx.insert(versionSnapshots)
        .values({
          id: newId("ver"),
          projectId,
          objectKind: "script_episode",
          objectId: current.id,
          version: current.version,
          snapshot: JSON.stringify({ name: current.name, content: current.content }),
          note: input.note ?? "",
          createdAt: updatedAt,
        })
        .run();
    }
    const value = tx.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, current.id)).get();
    if (!value) throw new Error("Script episode disappeared after update");
    return domainSuccess(
      value,
      [projectChange("script_episodes", { projectId, objectId: value.id })],
      {
        version: value.version,
      },
    );
  });
}

export function saveEpisodeWorkspace(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SaveEpisodeWorkspaceInput,
): DomainResult<typeof episodeProductionWorkspaces.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (typeof projectId !== "string") return projectId;
  if (!input.kind.trim()) return domainFailure("invalid_input", "workspace kind is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(
      and(eq(scriptEpisodes.id, input.scriptEpisodeId), eq(scriptEpisodes.projectId, projectId)),
    )
    .get();
  if (!episode) return domainFailure("not_found", "Episode not found");
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, input.scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, input.kind),
      ),
    )
    .get();

  if (!current) {
    const row = {
      id: newId("epw"),
      projectId,
      scriptEpisodeId: input.scriptEpisodeId,
      kind: input.kind,
      content: input.content,
      structured: input.structured ?? {},
      version: 0,
      updatedAt: now(),
    };
    db.insert(episodeProductionWorkspaces).values(row).run();
    return domainSuccess(
      row,
      [
        projectChange("episode_workspace", {
          projectId,
          scriptEpisodeId: input.scriptEpisodeId,
          workspaceKind: input.kind,
        }),
      ],
      { version: 0 },
    );
  }

  const invalidVersion = invalidExistingVersion(context, current.version);
  if (invalidVersion) return invalidVersion;
  if (current.content === input.content && sameStructured(current.structured, input.structured)) {
    return domainSuccess(current, [], { version: current.version, reused: true });
  }

  return db.transaction((tx) => {
    const updatedAt = now();
    const update = tx
      .update(episodeProductionWorkspaces)
      .set({
        content: input.content,
        ...(input.structured === undefined ? {} : { structured: input.structured }),
        version: current.version + 1,
        updatedAt,
      })
      .where(
        and(
          eq(episodeProductionWorkspaces.id, current.id),
          eq(episodeProductionWorkspaces.version, current.version),
        ),
      )
      .run();
    if (update.changes === 0) return versionConflict(current.version);
    if (current.content.length > 0) {
      tx.insert(versionSnapshots)
        .values({
          id: newId("ver"),
          projectId,
          objectKind: `episode_workspace:${input.kind}`,
          objectId: current.id,
          version: current.version,
          snapshot: JSON.stringify({ content: current.content, structured: current.structured }),
          note: input.note ?? "",
          createdAt: updatedAt,
        })
        .run();
    }
    const value = tx
      .select()
      .from(episodeProductionWorkspaces)
      .where(eq(episodeProductionWorkspaces.id, current.id))
      .get();
    if (!value) throw new Error("Episode workspace disappeared after update");
    return domainSuccess(
      value,
      [
        projectChange("episode_workspace", {
          projectId,
          scriptEpisodeId: input.scriptEpisodeId,
          workspaceKind: input.kind,
        }),
      ],
      { version: value.version },
    );
  });
}

export function deleteScriptWorkspaces(
  db: MarkArtLandDb,
  context: OperationContext,
  kind?: string,
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const where = kind
    ? and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind))
    : eq(scriptWorkspaces.projectId, projectId);
  return domainSuccess({ count: db.delete(scriptWorkspaces).where(where).run().changes }, [
    projectChange("script_workspace", { projectId, ...(kind ? { workspaceKind: kind } : {}) }),
  ]);
}

export function deleteEpisodeWorkspaces(
  db: MarkArtLandDb,
  context: OperationContext,
  scriptEpisodeId: string,
  kind?: string,
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const where = kind
    ? and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      )
    : and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
      );
  return domainSuccess(
    { count: db.delete(episodeProductionWorkspaces).where(where).run().changes },
    [
      projectChange("episode_workspace", {
        projectId,
        scriptEpisodeId,
        ...(kind ? { workspaceKind: kind } : {}),
      }),
    ],
  );
}
