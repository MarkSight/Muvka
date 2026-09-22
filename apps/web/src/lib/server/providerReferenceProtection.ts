import {
  type MarkArtLandDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  providerFileReferences,
  tasks,
} from "@markartland/db";
import { ACTIVE_GENERATION_STATES } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";

/**
 * Reference protection for deleting a provider connection (D-006).
 *
 * A definition may not be removed while anything still points at it: the
 * owner's saved default model, a project model binding, a live/recoverable
 * generation task, or an external provider file reference that only that
 * credential can address. Deleting under those references would leave silent
 * breakage — a task stuck forever, a default that resolves to nothing, or an
 * unreachable uploaded file.
 *
 * Nothing here cascades. The route answers 409 with this summary so the user
 * can go clear the reference in the place that owns it, and default models are
 * never silently reassigned.
 */

export type ProviderReferenceKind =
  | "default_model"
  | "project_binding"
  | "active_task"
  | "external_file";

export interface ProviderReference {
  kind: ProviderReferenceKind;
  /** Human-facing label (project name, task type, file name…) — never a credential. */
  label: string;
  /** Where the user goes to clear it. */
  href: string | null;
  /** Stable machine id (project id, task id, binding slot…). */
  id: string;
  scope: "user" | "system";
}

export interface ProviderReferenceSummary {
  providerId: string;
  references: ProviderReference[];
}

/**
 * A task that could still RUN against the connection. Only dispatchable
 * states count: the scheduler picks up "pending" rows and restart recovery
 * leaves running work cancelled — a "failed" row is terminal and never
 * resumes on its own. The only way a failed task runs again is the user
 * clicking 重试, and a text-kind retry re-resolves the CURRENT default model
 * (`retryTaskWithCurrentModel`) rather than the frozen reference, so counting
 * failed rows here would block deletion forever on a tombstone the user
 * cannot otherwise clear (there is no task delete).
 */
const REFERENCING_TASK_STATES = new Set<string>([...ACTIVE_GENERATION_STATES, "pending", "paused"]);

interface SettingsRow {
  key: string;
  value: string;
}

/**
 * Personal default models are stored per user in `settings` as
 * `personal_model_defaults:<userId>` JSON. Reading them raw keeps this owner
 * independent of `personalModels.ts`'s write path while still seeing every
 * saved default (including one for a kind the caller is not deleting).
 */
function readPersonalDefaults(db: MarkArtLandDb, userId: string): SettingsRow | undefined {
  return db.$client
    .prepare("SELECT key, value FROM settings WHERE key = ?")
    .get(`personal_model_defaults:${userId}`) as SettingsRow | undefined;
}

export function providerReferencesForConnection(
  db: MarkArtLandDb,
  input: { ownerId: string | null; providerId: string },
): ProviderReferenceSummary {
  const references: ProviderReference[] = [];
  const { ownerId, providerId } = input;

  // 1. The owner's saved default model for any kind.
  if (ownerId) {
    const row = readPersonalDefaults(db, ownerId);
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as Record<string, { providerId?: string }>;
        for (const [kind, entry] of Object.entries(parsed)) {
          if (entry?.providerId !== providerId) continue;
          references.push({
            kind: "default_model",
            id: kind,
            label: kind,
            href: "/settings?section=connections",
            scope: "user",
          });
        }
      } catch {
        // A corrupt defaults blob references nothing we can name; the write
        // path repairs it on the next save.
      }
    }
  }

  // 2. Global (and any legacy project-scoped) model bindings.
  const bindings = db
    .select({
      id: modelBindings.id,
      projectId: modelBindings.projectId,
      kind: modelBindings.kind,
      slot: modelBindings.slot,
      modelName: modelBindings.modelName,
    })
    .from(modelBindings)
    .where(eq(modelBindings.providerId, providerId))
    .all();
  for (const binding of bindings) {
    references.push({
      kind: "project_binding",
      id: binding.id,
      label: `${binding.kind}/${binding.slot}`,
      href: binding.projectId ? `/p/${binding.projectId}` : "/settings?section=connections",
      scope: binding.projectId ? "user" : "system",
    });
  }

  // 3. Live or resumable tasks whose frozen model reference pins this provider.
  //    A task's model is `provider::model`, but a bare model name is also
  //    possible, so both shapes are matched by prefix rather than equality.
  if (ownerId) {
    const rows = db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        type: tasks.type,
        state: tasks.state,
        model: tasks.model,
      })
      .from(tasks)
      .all();
    for (const row of rows) {
      if (!REFERENCING_TASK_STATES.has(row.state)) continue;
      if (!taskReferencesProvider(row.model, providerId)) continue;
      references.push({
        kind: "active_task",
        id: row.id,
        label: row.type,
        href: `/p/${row.projectId}/tasks`,
        scope: "user",
      });
    }
  }

  // 4. External file references uploaded under this connection's credential.
  const configId = db
    .select({ id: providerConfigs.id })
    .from(providerConfigs)
    .where(
      and(
        eq(providerConfigs.providerId, providerId),
        ownerId ? eq(providerConfigs.userId, ownerId) : isNull(providerConfigs.userId),
      ),
    )
    .get();
  if (configId) {
    const files = db
      .select({ id: providerFileReferences.id, filename: providerFileReferences.filename })
      .from(providerFileReferences)
      .where(
        and(
          eq(providerFileReferences.configId, configId.id),
          eq(providerFileReferences.state, "ready"),
        ),
      )
      .all();
    for (const file of files) {
      references.push({
        kind: "external_file",
        id: file.id,
        label: file.filename ?? file.id,
        href: null,
        scope: "user",
      });
    }
  }

  return { providerId, references };
}

/** `provider::model`, `provider:workflow` and a bare name all count. */
function taskReferencesProvider(model: string | null, providerId: string): boolean {
  if (!model) return false;
  if (model === providerId) return true;
  return model.startsWith(`${providerId}::`) || model.startsWith(`${providerId}:`);
}

/**
 * True when this provider id names a personal definition at all — used by the
 * delete route to decide between "clear my personal connection to a built-in"
 * and "remove my own definition".
 */
export function isPersonalProviderId(db: MarkArtLandDb, providerId: string): boolean {
  return Boolean(
    db
      .select({ id: personalProviderDefinitions.id })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, providerId))
      .get(),
  );
}
