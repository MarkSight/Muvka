import { validateMutationMetadata } from "@/lib/server/requestSecurity";
import { type NextRequest, NextResponse } from "next/server";

export function middleware(request: NextRequest) {
  const error = validateMutationMetadata(request);
  return error
    ? NextResponse.json({ error: error.code }, { status: error.status })
    : NextResponse.next();
}

export const config = { matcher: "/api/:path*" };
