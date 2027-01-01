import { NextRequest, NextResponse } from "next/server";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { previewOverageForBooking } from "@/lib/payments/billing/overage-preview";
import { orgFundingRefusal } from "@/lib/payments/checkout/org-funding";
import { quoteOrgBooking } from "@/lib/payments/checkout/org-quote";
import {
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import {
  CheckoutPreviewQuerySchema,
  type CheckoutPreviewResponse,
} from "@/schemas/organizations";
import { isId, NO_ROW_ID } from "@/schemas/common/id";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/**
 * Advisory pre-checkout overage preview. Any ACTIVE member can ask
 * "will booking this plan via this org breach my cap, and what does it cost?".
 *
 * The price is derived on the server exactly as checkout derives it for this
 * payer (GST, the applied code, a class's sessions left), so the quote is what
 * `recordOverageAtCheckout` charges. `fundingRefusal` is the refusal checkout
 * would answer for this payer on coverage, GST or a mentorship with no session
 * that fits, so the picker can disable the organisation before Pay.
 * `sessionsFit` is how many of a mentorship's sessions a blocking programme takes now.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) return access.error;

  const query = new URL(req.url).searchParams;
  const parsed = CheckoutPreviewQuerySchema.safeParse({
    planType: query.get("planType"),
    planId: query.get("planId"),
    eventId: query.get("eventId") ?? undefined,
    discountCode: query.get("discountCode") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid preview params", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const quote = await quoteOrgBooking({
    ...parsed.data,
    organizationId: orgId,
    buyerUserId: access.session.user.id,
    viaToken: parseViaToken(req.cookies.get(EXPERT_VIA_COOKIE)?.value),
  });
  if (quote === null) {
    return NextResponse.json({ error: "Plan not found" }, { status: 404 });
  }

  // A platform admin reads through a stub membership whose id names no row.
  const orgMembershipId = isId(access.member.id) ? access.member.id : NO_ROW_ID;
  const result = await previewOverageForBooking({
    organizationId: orgId,
    orgMembershipId,
    coveredPlanType: parsed.data.planType,
    ...quote,
  });
  const fundingRefusal = await orgFundingRefusal(
    orgId,
    orgMembershipId,
    parsed.data.planType,
    parsed.data.planId,
  );

  return NextResponse.json(
    withAmountCurrency({
      ...result,
      fundingRefusal,
    } satisfies CheckoutPreviewResponse),
  );
}
