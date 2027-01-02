/** The one reading of a refund's status at Razorpay, shared by the client, the webhook and the jobs. */
import { type Prisma, RefundStatus } from "@prisma/client";

import type { RefundResult } from "@/lib/payments/core/types";
import { refundMetadataObject } from "@/schemas/refund-metadata";

/** Every status Razorpay documents for a refund, in any letter case. */
const KNOWN: Readonly<Record<string, RefundStatus>> = {
  processed: RefundStatus.SUCCEEDED,
  succeeded: RefundStatus.SUCCEEDED,
  failed: RefundStatus.FAILED,
  cancelled: RefundStatus.CANCELLED,
  canceled: RefundStatus.CANCELLED,
  pending: RefundStatus.PENDING,
};

/** A status nobody has mapped settles nothing, so it reads as pending; {@link unknownRefundStatus} sends it to a person. */
export function mapGatewayRefundStatus(
  status: string | null | undefined,
): RefundStatus {
  return KNOWN[status?.trim().toLowerCase() ?? ""] ?? RefundStatus.PENDING;
}

/** The gateway's own word when it is none we know, else null. */
export function unknownRefundStatus(
  status: string | null | undefined,
): string | null {
  const word = status?.trim().toLowerCase();
  return word && !(word in KNOWN) ? word : null;
}

/** A refund row's metadata once the gateway answered: ours first, then its notes and what a ticket about it needs. */
export function withGatewayFacts(
  stored: unknown,
  gateway: Pick<RefundResult, "metadata" | "unknownStatus" | "bankReference">,
): Prisma.InputJsonValue {
  const facts = {
    ...refundMetadataObject(stored),
    ...gateway.metadata,
    unknownStatus: gateway.unknownStatus ?? null,
    ...(gateway.bankReference ? { bankReference: gateway.bankReference } : {}),
  };
  return facts as Prisma.InputJsonValue;
}
