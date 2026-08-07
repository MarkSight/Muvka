import { detectFfmpeg } from "@/lib/server/ffmpeg";
import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json(await detectFfmpeg());
}
