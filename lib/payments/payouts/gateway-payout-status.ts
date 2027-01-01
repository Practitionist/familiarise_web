/**
 * RazorpayX's own status for a payout, stored on the payout row only forward in
 * RazorpayX's order. Every path that reads a RazorpayX answer records it here.
 */
import { GatewayPayoutStatus } from "@prisma/client";
import { z } from "zod";

import prisma, { type PrismaLike } from "@/lib/prisma";
import type { PayoutLookup } from "@/lib/payments/payouts/payout-gateway-lookup";
import { bookPayoutFee } from "@/lib/payments/ledger/payout-fee";

/** RazorpayX's payout statuses as it spells them. */
export const razorpayXPayoutStatusSchema = z.enum([
  "pending",
  "queued",
  "scheduled",
  "processing",
  "processed",
  "reversed",
  "rejected",
  "cancelled",
  "failed",
]);
export type RazorpayXPayoutStatus = z.infer<typeof razorpayXPayoutStatusSchema>;

const STORED: Record<RazorpayXPayoutStatus, GatewayPayoutStatus> = {
  pending: GatewayPayoutStatus.PENDING,
  queued: GatewayPayoutStatus.QUEUED,
  scheduled: GatewayPayoutStatus.SCHEDULED,
  processing: GatewayPayoutStatus.PROCESSING,
  processed: GatewayPayoutStatus.PROCESSED,
  reversed: GatewayPayoutStatus.REVERSED,
  rejected: GatewayPayoutStatus.REJECTED,
  cancelled: GatewayPayoutStatus.CANCELLED,
  failed: GatewayPayoutStatus.FAILED,
};

// Approval comes before the balance queue or a schedule, and a terminal answer ends the order.
const RANK: Record<GatewayPayoutStatus, number> = {
  PENDING: 1,
  QUEUED: 2,
  SCHEDULED: 2,
  PROCESSING: 3,
  PROCESSED: 4,
  REVERSED: 5,
  REJECTED: 5,
  CANCELLED: 5,
  FAILED: 5,
};

/** The stored statuses a report of `next` may replace: every earlier one, and FAILED once the money is credited back. */
export function gatewayStatusPredecessors(
  next: GatewayPayoutStatus,
): GatewayPayoutStatus[] {
  return Object.values(GatewayPayoutStatus).filter(
    (stored) =>
      RANK[stored] < RANK[next] ||
      (next === GatewayPayoutStatus.REVERSED &&
        stored === GatewayPayoutStatus.FAILED),
  );
}

/** RazorpayX's status, or null for a value RazorpayX does not document. */
export function parseGatewayPayoutStatus(
  raw: string | null | undefined,
): GatewayPayoutStatus | null {
  const parsed = razorpayXPayoutStatusSchema.safeParse(raw?.toLowerCase());
  return parsed.success ? STORED[parsed.data] : null;
}

/** The payout row a RazorpayX answer belongs to: our id, or on the expert rail its RazorpayX id. */
export type GatewayStatusTarget =
  | { rail: "expert"; id: string }
  | { rail: "expert"; providerPayoutId: string }
  | { rail: "org"; id: string };

/**
 * Stores RazorpayX's status when the row holds none or an earlier one, with the
 * time the row moved into it; true when the row moved. Raw SQL so `updatedAt`,
 * which the payout jobs age rows by, is untouched. An undocumented status writes nothing.
 */
export async function recordGatewayPayoutStatus(
  db: PrismaLike,
  target: GatewayStatusTarget,
  raw: string | null | undefined,
): Promise<boolean> {
  const status = parseGatewayPayoutStatus(raw);
  if (!status) return false;
  const earlier = gatewayStatusPredecessors(status);
  if (target.rail === "org") {
    return (
      (await db.$executeRaw`UPDATE "OrganizationPayout"
        SET "gatewayStatus" = ${status}::"GatewayPayoutStatus", "gatewayStatusAt" = now()
        WHERE "id" = ${target.id}::uuid
          AND ("gatewayStatus" IS NULL OR "gatewayStatus" = ANY(${earlier}::"GatewayPayoutStatus"[]))`) >
      0
    );
  }
  if ("providerPayoutId" in target) {
    return (
      (await db.$executeRaw`UPDATE "ExpertPayout"
        SET "gatewayStatus" = ${status}::"GatewayPayoutStatus", "gatewayStatusAt" = now()
        WHERE "providerPayoutId" = ${target.providerPayoutId}
          AND ("gatewayStatus" IS NULL OR "gatewayStatus" = ANY(${earlier}::"GatewayPayoutStatus"[]))`) >
      0
    );
  }
  return (
    (await db.$executeRaw`UPDATE "ExpertPayout"
      SET "gatewayStatus" = ${status}::"GatewayPayoutStatus", "gatewayStatusAt" = now()
      WHERE "id" = ${target.id}::uuid
        AND ("gatewayStatus" IS NULL OR "gatewayStatus" = ANY(${earlier}::"GatewayPayoutStatus"[]))`) >
    0
  );
}

/**
 * Records what a RazorpayX status read answered, before any classification, and
 * books the payout's fee when the answer is processed or reversed; a failed write
 * goes to `onError` and never stops the caller.
 */
export async function recordStatusRead(
  target: GatewayStatusTarget,
  lookup: PayoutLookup | null,
  onError: (err: unknown) => void,
): Promise<void> {
  if (lookup?.kind !== "status") return;
  await recordGatewayPayoutStatus(prisma, target, lookup.status).catch(onError);
  if (lookup.gatewayPayoutId) {
    await bookPayoutFee(
      prisma,
      lookup.gatewayPayoutId,
      lookup.status,
      lookup.fee,
    ).catch(onError);
  }
}
