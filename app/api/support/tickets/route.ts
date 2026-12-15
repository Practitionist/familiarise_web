import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { CreateSupportTicketSchema } from "@/schemas/support";
import { assertBodySize } from "@/lib/validation/limits";
import { supportError } from "@/lib/api/support-http";
import { createOutboundStaffSupportTicket } from "@/lib/support/create-ticket";
import { outboundIssueTypeError } from "@/lib/support/outbound-issue-type";
import { stripCallbackTags } from "@/lib/validation/phone";

const STAFF_OUTBOUND_ROUTE = "staff.support-tickets";

const OutboundSupportTicketSchema = CreateSupportTicketSchema.extend({
  targetUserId: z.string().trim().min(1).max(200),
});

/** The target lookup names the caller: their id, or their email as the lookup matches one. */
const namesCaller = (
  lookup: string,
  caller: { id: string; email?: string | null },
) =>
  lookup === caller.id || lookup.toLowerCase() === caller.email?.toLowerCase();

export async function POST(req: NextRequest) {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;
  const { session } = auth;

  const tooLarge = assertBodySize(req);
  if (tooLarge) return tooLarge;

  const peek: unknown = await req
    .clone()
    .json()
    .catch(() => null);
  const target = z
    .object({ targetUserId: z.string().trim().min(1) })
    .safeParse(peek);
  if (!target.success)
    return supportError({
      status: 400,
      code: "VALIDATION_FAILED",
      message: "Choose a customer for this outbound message.",
    });

  try {
    const result = OutboundSupportTicketSchema.safeParse(peek);
    if (!result.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: result.error.flatten(),
        context: { route: STAFF_OUTBOUND_ROUTE, action: "create" },
      });
    }
    const validatedData = result.data;

    // A case staff open for a customer takes only the issue types an outbound request offers.
    const issueTypeError = namesCaller(validatedData.targetUserId, session.user)
      ? null
      : outboundIssueTypeError(validatedData.issueType, STAFF_OUTBOUND_ROUTE);
    if (issueTypeError) return issueTypeError;

    if (!stripCallbackTags(validatedData.description).trim()) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        message: "Description is required",
        context: { route: STAFF_OUTBOUND_ROUTE, action: "create" },
      });
    }

    const ticket = await createOutboundStaffSupportTicket({
      staffUserId: session.user.id,
      staffUserName: session.user.name,
      targetLookup: validatedData.targetUserId,
      title: validatedData.title,
      description: validatedData.description,
      priority: validatedData.priority,
      category: validatedData.category,
      issueType: validatedData.issueType,
      organizationId: validatedData.organizationId,
      paymentId: validatedData.paymentId,
    });

    if (!ticket) {
      return NextResponse.json(
        {
          error: "Target user not found.",
          code: "NOT_FOUND",
        },
        { status: 404 },
      );
    }

    return NextResponse.json(ticket, { status: 201 });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: STAFF_OUTBOUND_ROUTE, action: "create" },
    });
  }
}
