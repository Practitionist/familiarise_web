/**
 * GET /api/staff/support-inbox/[caseKey] — one case's workspace: the
 * person, booking, payment and org context, past cases, and the unified
 * timeline (private notes included — this route is staff-only). Email and
 * payment are shaped by the viewer's own grants; mutations stay on the
 * existing ticket and thread routes and their guards.
 */

import type { PlatformRole } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";

import { supportError } from "@/lib/api/support-http";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { parseCaseKey } from "@/lib/support/case-key";
import { readCaseWorkspace } from "@/lib/support/case-workspace";
import { isId } from "@/schemas/common/id";

const ROUTE = "staff.support-inbox.case";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ caseKey: string }> },
) {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;
  const { caseKey } = await params;
  const ref = parseCaseKey(caseKey);
  if (!ref || ref.kind === "booking" || !isId(ref.id)) {
    return supportError({
      status: 404,
      code: "NOT_FOUND",
      context: { route: ROUTE },
    });
  }
  try {
    const role = auth.session.user.role as PlatformRole;
    const data = await readCaseWorkspace(ref, {
      showContact: hasBackofficePermission(role, "users.read"),
      showPayment: hasBackofficePermission(role, "payments.read"),
      showErrors: hasBackofficePermission(role, "engineering.escalate"),
    });
    if (!data) {
      return supportError({
        status: 404,
        code: "NOT_FOUND",
        message: "This case doesn't exist",
        context: { route: ROUTE, caseKey },
      });
    }
    if (data.payment) {
      logPaymentView({
        ...paymentViewOf(req.headers),
        actorUserId: auth.session.user.id,
        screen: "case",
        customerUserIds: [data.payment.buyerId],
        caseId: data.caseId,
      });
    }
    return NextResponse.json(
      { data },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: ROUTE, caseKey },
    });
  }
}
