/**
 * Whether an expert's confirmed no-show reopens the plan, and to when: the one
 * condition the proposal notice and the confirmation share.
 */
import type { Prisma } from "@prisma/client";

import { INCIDENT_REFUND_KEY_PREFIX } from "./incident-keys";

/** A confirmed miss reopens the plan for this long after the later of its end and the confirmation. */
const REOPEN_MS = 7 * 86_400_000;

/** The plan payment fields that tell whether the money already went back. */
export const PLAN_MONEY_SELECT = {
  where: { paymentStatus: "SUCCEEDED", deletedAt: null },
  select: {
    refundOwedKey: true,
    refunds: { select: { dedupeKey: true, status: true } },
    disputes: { select: { status: true, deductedAmountPaise: true } },
  },
} satisfies Prisma.AppointmentSelect["payments"];

interface PlanMoney {
  refundOwedKey: string | null;
  refunds: readonly { dedupeKey: string | null; status: string }[];
  disputes: readonly {
    status: string;
    deductedAmountPaise: number | bigint | null;
  }[];
}

export const LIVE_REFUND = (status: string) =>
  status !== "FAILED" && status !== "CANCELLED";

/** A refund key that pays this session by name: the day-14 `occ:` key, an incident's, or an expert-absent ruling's. */
export const refundNamesSession = (dedupeKey: string, occurrenceId: string) =>
  dedupeKey.startsWith(`occ:${occurrenceId}:`) ||
  dedupeKey.startsWith(`expert-absent:${occurrenceId}:`) ||
  (dedupeKey.startsWith(INCIDENT_REFUND_KEY_PREFIX) &&
    dedupeKey.includes(`:${occurrenceId}:`));

/** A bank verdict against the platform, unless it closed with nothing deducted. */
const moneyTakenBack = (d: PlanMoney["disputes"][number]) =>
  d.status === "LOST" ||
  d.status === "CHARGE_REFUNDED" ||
  (d.status === "CLOSED" && Number(d.deductedAmountPaise ?? 1) > 0);

/** The plan's money for the missed session already went back, or is owed back. */
function moneyReturned(
  payments: readonly PlanMoney[],
  occurrenceId: string,
): boolean {
  return payments.some(
    (p) =>
      p.refundOwedKey !== null ||
      p.disputes.some(moneyTakenBack) ||
      p.refunds.some(
        (r) =>
          LIVE_REFUND(r.status) &&
          !!r.dedupeKey &&
          refundNamesSession(r.dedupeKey, occurrenceId),
      ),
  );
}

/** What a confirmed miss does to the plan: reopens it, or not, because the plan ended or its money went back. */
export type PlanNoShowEffect = "reopens" | "ended" | "returned";

/** Only a live plan whose money is still held is reopened; any other status has been settled or never ran. */
export function planNoShowEffect(
  plan: { status: string; payments: readonly PlanMoney[] },
  occurrenceId: string,
): PlanNoShowEffect {
  if (plan.status !== "APPROVED") return "ended";
  return moneyReturned(plan.payments, occurrenceId) ? "returned" : "reopens";
}

export const planNoShowReopens = (
  plan: Parameters<typeof planNoShowEffect>[0],
  occurrenceId: string,
): boolean => planNoShowEffect(plan, occurrenceId) === "reopens";

/** The new end: 7 days after the later of the plan's end and the confirmation. */
export const reopenedPlanEnd = (planEnd: Date, confirmedAt: Date): Date =>
  new Date(Math.max(planEnd.getTime(), confirmedAt.getTime()) + REOPEN_MS);
