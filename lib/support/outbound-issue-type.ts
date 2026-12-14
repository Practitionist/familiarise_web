import type { NextResponse } from "next/server";

import { supportError } from "@/lib/api/support-http";

import { isOutboundIssueType } from "./case-topic";

/**
 * The 400 for a case staff open for a customer under an issue type an outbound request does not
 * offer; null when the issue type is offered or none was sent. Both doors that open such a case
 * ask here, once they know the customer is not the caller.
 */
export function outboundIssueTypeError(
  issueType: string | null | undefined,
  route: string,
): NextResponse | null {
  if (!issueType || isOutboundIssueType(issueType)) return null;
  return supportError({
    status: 400,
    code: "VALIDATION_FAILED",
    message:
      "A request opened for a customer cannot use this issue type. Choose one from the list.",
    detail: { issueType },
    context: { route, action: "create" },
  });
}
