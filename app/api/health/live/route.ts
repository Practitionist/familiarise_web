import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** Liveness: the process answers. It checks no dependency, so a database outage never restarts a container. */
export function GET() {
  return NextResponse.json(
    { status: "ok" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
