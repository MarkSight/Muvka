import { serverContext } from "@/lib/server/context";
import {
  EpisodeCharacterBindingInputSchema,
  deleteEpisodeCharacterBinding,
  getEpisodeContinuity,
  updateEpisodeContinuity,
  upsertEpisodeCharacterBinding,
} from "@/lib/server/dataObjects/continuityCommands";
import { type OperationContext, createOperationContext } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { ContinuityEnforcement, ContinuityPolicy } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

const UpdateBody = z
  .object({
    policy: ContinuityPolicy.optional(),
    enforcement: ContinuityEnforcement.optional(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict()
  .refine((input) => input.policy !== undefined || input.enforcement !== undefined, {
    message: "policy or enforcement is required",
  });

const BindingBody = EpisodeCharacterBindingInputSchema.omit({ scriptEpisodeId: true });

const DeleteBindingBody = EpisodeCharacterBindingInputSchema.pick({
  characterAssetId: true,
});

function context(projectId: string, episodeId: string, expectedVersion?: number): OperationContext {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: `episode-continuity-${episodeId}-${crypto.randomUUID()}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

function failureResponse(result: {
  code: Parameters<typeof domainErrorStatus>[0];
  message: string;
}) {
  return NextResponse.json(
    { error: result.code, message: result.message },
    { status: domainErrorStatus(result.code) },
  );
}

async function authorize(projectId: string) {
  return requireProject(projectId);
}

/** Read policy, enforcement, and the normalized binding set through the continuity owner. */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const { db } = serverContext();
  const result = getEpisodeContinuity(db, context(projectId, episodeId), episodeId);
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ continuity: result.value, version: result.version });
}

/** Update episode policy/enforcement with the owner's optimistic-concurrency contract. */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = UpdateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = updateEpisodeContinuity(
    db,
    context(projectId, episodeId, parsed.data.expectedVersion),
    {
      scriptEpisodeId: episodeId,
      policy: parsed.data.policy,
      enforcement: parsed.data.enforcement,
    },
  );
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({
    continuity: result.value,
    version: result.version,
    reused: result.reused,
  });
}

/** Upsert one episode character binding; all relation validation remains in continuityCommands. */
export async function POST(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = BindingBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = upsertEpisodeCharacterBinding(db, context(projectId, episodeId), {
    scriptEpisodeId: episodeId,
    ...parsed.data,
  });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ binding: result.value, reused: result.reused });
}

/** Delete one binding; absence is an idempotent success decided by continuityCommands. */
export async function DELETE(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await authorize(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = DeleteBindingBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = deleteEpisodeCharacterBinding(db, context(projectId, episodeId), {
    scriptEpisodeId: episodeId,
    characterAssetId: parsed.data.characterAssetId,
  });
  if (!result.ok) return failureResponse(result);
  return NextResponse.json({ count: result.value.count, reused: result.reused });
}
