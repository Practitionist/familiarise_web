import { NextResponse, type NextRequest } from "next/server";

import { malformedIdResponse, parseRequestBody } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { opsActorOf } from "@/lib/backoffice/ops-action-log";
import { previewSessionDecision } from "@/lib/backoffice/session-refund-limit";
import { sessionDecisionQuerySchema } from "@/schemas/backoffice/door-impact";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** What `?decision=` on this session can refund, and why this operator may not take it; nothing is written. */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ occurrenceId: string }> },
) {
  const auth = await requireBackofficeSurface("classSeries.support");
  if (auth.error) return auth.error;
  const { occurrenceId } = await params;
  const malformed = malformedIdResponse(occurrenceId);
  if (malformed) return malformed;
  const query = parseRequestBody(
    sessionDecisionQuerySchema,
    Object.fromEntries(req.nextUrl.searchParams),
    "Name the decision to price.",
  );
  if (query.error) return query.error;
  return NextResponse.json(
    withAmountCurrency(
      await previewSessionDecision(opsActorOf(auth.session), {
        occurrenceId,
        decision: query.data.decision,
      }),
    ),
    { headers: { "Cache-Control": "no-store" } },
  );
}
