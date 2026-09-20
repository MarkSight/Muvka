import { serverContext } from "@/lib/server/context";
import {
  REVIEW_ANNOTATION_BODY_MAX_LENGTH,
  REVIEW_ANNOTATION_STATUSES,
  REVIEW_ANNOTATION_TARGET_KINDS,
  createReviewAnnotation,
  listReviewAnnotations,
  setReviewAnnotationStatus,
} from "@/lib/server/dataObjects/reviewAnnotationCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };
const TargetKind = z.enum(REVIEW_ANNOTATION_TARGET_KINDS);
const Status = z.enum(REVIEW_ANNOTATION_STATUSES);
const CreateBody = z.object({
  targetKind: TargetKind,
  targetId: z.string().trim().min(1),
  body: z.string().trim().min(1).max(REVIEW_ANNOTATION_BODY_MAX_LENGTH),
  snapshotVersion: z.number().int().nonnegative().nullable().optional(),
});
const PatchBody = z.object({
  annotationId: z.string().trim().min(1),
  status: Status,
});

function statusFor(code: string) {
  if (code === "not_found") return 404;
  if (code === "invalid_relation") return 409;
  return 400;
}

export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const url = new URL(req.url);
  const targetKind = url.searchParams.get("targetKind");
  const targetId = url.searchParams.get("targetId");
  const status = url.searchParams.get("status");
  const parsed = z
    .object({
      targetKind: TargetKind.optional(),
      targetId: z.string().trim().min(1).optional(),
      status: Status.optional(),
    })
    .refine((value) => Boolean(value.targetKind) === Boolean(value.targetId))
    .safeParse({
      ...(targetKind === null ? {} : { targetKind }),
      ...(targetId === null ? {} : { targetId }),
      ...(status === null ? {} : { status }),
    });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = listReviewAnnotations(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data,
  );
  return result.ok
    ? NextResponse.json({ annotations: result.value })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}

export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = createReviewAnnotation(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data,
  );
  return result.ok
    ? NextResponse.json({ annotation: result.value }, { status: 201 })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}

export async function PATCH(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = setReviewAnnotationStatus(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    parsed.data.annotationId,
    parsed.data.status,
  );
  return result.ok
    ? NextResponse.json({ annotation: result.value, reused: result.reused ?? false })
    : NextResponse.json({ error: result.code }, { status: statusFor(result.code) });
}
