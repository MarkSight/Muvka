import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  PersonalProviderNotFound,
  PersonalProviderRevisionConflict,
  definitionWasDeletedBy,
  deletePersonalProviderDefinition,
  deleteProviderConfig,
  updatePersonalProviderDefinition,
  upsertProviderConfig,
} from "@/lib/server/dataObjects/systemConfigCommands";
import {
  findVisibleProviderDefinition,
  visibleProviderDefinitionEntries,
} from "@/lib/server/providerDefinitions";
import { providerReferencesForConnection } from "@/lib/server/providerReferenceProtection";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { maskedProviderInputValues, providerSetKeys } from "@/lib/server/secrets";
import { and, eq, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  UpdatePersonalProviderBodySchema,
  buildPersonalProviderDefinition,
  providerClearKeysSchema,
  providerInputValuesSchema,
  validatePersonalProviderDefinition,
} from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * One personal connection: edit, enable/disable, clear.
 *
 * Two shapes share this path because the settings page treats them as one
 * list (D-003):
 *  - a BUILT-IN provider id uses the original body and the original semantics
 *    (clear the personal connection; the built-in definition is never deleted);
 *  - a `personal_…` id additionally carries `definition`/`capabilities` and is
 *    updated under an optimistic lock, or deleted outright.
 */

/** Built-in body: unchanged from before this feature (D-004). */
const BuiltinBody = z
  .object({
    enabled: z.boolean().optional(),
    inputValues: z.record(z.string()).optional(),
    clearKeys: z.array(z.string()).optional(),
    enabledModels: z.array(z.string()).optional(),
  })
  .strict();

export async function PUT(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const { db } = serverContext();

  const visible = findVisibleProviderDefinition(db, userId, providerId);
  // Invisible (another user's, or nonexistent) reports the same 404 — the
  // endpoint never confirms that someone else's definition exists.
  if (!visible) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const isPersonal = !BUILTIN_PROVIDERS.some((def) => def.id === providerId);
  if (!isPersonal) return putBuiltin(req, providerId, userId);

  const visibleRevision =
    visibleProviderDefinitionEntries(db, userId).find((entry) => entry.def.id === providerId)
      ?.revision ?? 1;

  const parsed = UpdatePersonalProviderBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  let nextDefinition = visible;
  if (parsed.data.definition) {
    const validation = validatePersonalProviderDefinition(parsed.data.definition);
    if (!validation.ok) {
      const first = validation.errors[0];
      return NextResponse.json(
        {
          error: first?.code ?? "invalid_input",
          message: first?.message ?? "",
          fields: validation.errors,
        },
        { status: 400 },
      );
    }
    nextDefinition = buildPersonalProviderDefinition(parsed.data.definition, providerId);
  }

  if (parsed.data.inputValues) {
    const values = providerInputValuesSchema(nextDefinition).safeParse(parsed.data.inputValues);
    if (!values.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: values.error.flatten() },
        { status: 400 },
      );
    }
  }
  if (parsed.data.clearKeys) {
    const cleared = providerClearKeysSchema(nextDefinition).safeParse(parsed.data.clearKeys);
    if (!cleared.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: cleared.error.flatten() },
        { status: 400 },
      );
    }
  }

  // Editing the DECLARATION is an optimistic-lock write and must name the
  // revision the editor was looking at. A pure connection change (enable /
  // disable, save or clear a key) is not an edit of the declaration, so it
  // does not have to — otherwise a stale settings page could not even turn a
  // connection off.
  if (parsed.data.definition && parsed.data.expectedRevision === undefined) {
    return NextResponse.json(
      {
        error: "invalid_input",
        message: "expectedRevision is required when editing the connection definition",
        fields: { fieldErrors: { expectedRevision: ["Required"] } },
      },
      { status: 400 },
    );
  }

  try {
    const result = db.transaction((tx) => {
      let revision = visibleRevision;
      if (parsed.data.definition) {
        // Definition first: if the revision is stale nothing at all is written,
        // and a rejected edit never leaves the credential row half-updated.
        const updated = updatePersonalProviderDefinition(tx as never, {
          userId,
          providerId,
          expectedRevision: parsed.data.expectedRevision as number,
          definition: nextDefinition,
          capabilities: parsed.data.definition.capabilities,
        });
        revision = updated.revision;
      }
      const writesConfig =
        parsed.data.enabled !== undefined ||
        parsed.data.inputValues !== undefined ||
        parsed.data.clearKeys !== undefined ||
        parsed.data.enabledModels !== undefined;
      if (writesConfig) {
        upsertProviderConfig(
          tx as never,
          nextDefinition,
          {
            ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
            ...(parsed.data.inputValues !== undefined
              ? { inputValues: parsed.data.inputValues }
              : {}),
            ...(parsed.data.clearKeys !== undefined ? { clearKeys: parsed.data.clearKeys } : {}),
            ...(parsed.data.enabledModels !== undefined
              ? { enabledModels: parsed.data.enabledModels }
              : {}),
          },
          userId,
        );
      }
      return { revision };
    });

    const config = db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, userId)))
      .get();
    return NextResponse.json({
      ok: true,
      revision: result.revision,
      provider: nextDefinition,
      config: config
        ? {
            ...config,
            inputValues: maskedProviderInputValues(config, nextDefinition),
            setKeys: providerSetKeys(config, nextDefinition),
          }
        : null,
    });
  } catch (error) {
    if (error instanceof PersonalProviderRevisionConflict) {
      // The user reloads and resubmits; nothing was overwritten.
      return NextResponse.json(
        { error: "revision_conflict", currentRevision: error.currentRevision },
        { status: 409 },
      );
    }
    if (error instanceof PersonalProviderNotFound) {
      return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
    }
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }
}

/** Built-in path: exactly the pre-existing behaviour, just resolved per user. */
async function putBuiltin(req: Request, providerId: string, userId: string): Promise<Response> {
  const provider = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  if (!provider) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const parsed = BuiltinBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: inputValues.error.flatten() },
        { status: 400 },
      );
    }
  }
  if (parsed.data.clearKeys) {
    const clearKeys = providerClearKeysSchema(provider).safeParse(parsed.data.clearKeys);
    if (!clearKeys.success) {
      return NextResponse.json(
        { error: "invalid_input", fields: clearKeys.error.flatten() },
        { status: 400 },
      );
    }
  }

  const { db } = serverContext();
  try {
    upsertProviderConfig(db, provider, parsed.data, userId);
  } catch (error) {
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }
  return NextResponse.json({ ok: true });
}

/**
 * Built-in: clear this user's personal connection (idempotent 204).
 * Personal: remove the definition after reference protection (D-006); an
 * unreferenced but already-gone object is still 204, another user's is 404.
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const { db } = serverContext();

  const isBuiltin = BUILTIN_PROVIDERS.some((def) => def.id === providerId);
  if (isBuiltin) {
    deleteProviderConfig(db, providerId, userId);
    return new NextResponse(null, { status: 204 });
  }

  // Personal: another user's id (or an id we never minted) is a 404 before
  // anything else, so a cross-user delete can never mutate a row. A connection
  // THIS user already removed is still their own object — repeat deletes are
  // idempotent 204s, matching the built-in path.
  if (!findVisibleProviderDefinition(db, userId, providerId)) {
    const known =
      definitionWasDeletedBy(db, providerId, userId) ||
      Boolean(
        db
          .select({ id: providerConfigs.id })
          .from(providerConfigs)
          .where(
            and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, userId)),
          )
          .get(),
      );
    if (!known) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
    // Clean up a leftover credential row from an interrupted earlier delete.
    deleteProviderConfig(db, providerId, userId);
    return new NextResponse(null, { status: 204 });
  }

  const summary = providerReferencesForConnection(db, { ownerId: userId, providerId });
  if (summary.references.length > 0) {
    return NextResponse.json(
      { error: "provider_in_use", references: summary.references },
      { status: 409 },
    );
  }

  try {
    deletePersonalProviderDefinition(db, { userId, providerId });
  } catch (error) {
    if (error instanceof PersonalProviderNotFound) {
      return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
    }
    throw error;
  }
  return new NextResponse(null, { status: 204 });
}
