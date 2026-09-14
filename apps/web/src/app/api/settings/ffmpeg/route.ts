import { currentUserId } from "@/lib/server/auth";
import { detectFfmpeg } from "@/lib/server/ffmpeg";
import { NextResponse } from "next/server";

export async function GET() {
  const userId = await currentUserId();
  if (!userId) return new NextResponse(null, { status: 401 });
  return NextResponse.json(await detectFfmpeg());
}
