import { NextResponse } from "next/server";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readCancelImpact } from "@/lib/moderation/cancel-user-engagements";

/** What the suspend and ban dialogs say will be cancelled, before anything is. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const auth = await requireBackofficeSurface("users.moderate");
  if (auth.error) return auth.error;
  const { userId } = await params;
  const malformed = malformedIdResponse(userId);
  if (malformed) return malformed;
  return NextResponse.json(await readCancelImpact(userId), {
    headers: { "Cache-Control": "no-store" },
  });
}
