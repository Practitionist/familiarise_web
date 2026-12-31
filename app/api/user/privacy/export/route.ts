/** GET /api/user/privacy/export — the signed-in person downloads a copy of their own data. */
import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-server";
import {
  buildPrivacyExport,
  privacyExportFile,
} from "@/lib/compliance/privacy-export";

export async function GET() {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  try {
    const payload = await buildPrivacyExport(userId);
    return payload
      ? privacyExportFile(userId, payload)
      : NextResponse.json({ error: "User not found" }, { status: 404 });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "compliance", op: "privacyExport.GET" } },
    );
    return NextResponse.json(
      { error: "Could not generate your data export" },
      { status: 500 },
    );
  }
}
