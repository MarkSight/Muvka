import { NextResponse } from "next/server";

/**
 * Runtime-host handshake endpoint.  It deliberately avoids database access so
 * a host can distinguish this product from an arbitrary service occupying a
 * loopback port before it considers the process reusable.
 */
export function GET(request: Request) {
  const expectedToken = process.env.MARKARTLAND_RUNTIME_TOKEN;
  const actualToken = request.headers.get("x-markartland-runtime-token");
  if (!expectedToken || actualToken !== expectedToken) {
    return NextResponse.json({ error: "runtime_identity_required" }, { status: 403 });
  }
  return NextResponse.json({
    product: "markartland",
    version: process.env.MARKARTLAND_RUNTIME_VERSION ?? "0.2.20",
    token: actualToken,
  });
}
