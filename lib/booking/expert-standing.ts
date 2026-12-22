import { BookingMode, ExpertVerificationStatus, Prisma } from "@prisma/client";
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import {
  expertNotVerifiedError,
  planWithdrawnError,
} from "@/lib/booking/booking-rule-error";
import { mayDeliverPlan } from "@/lib/enterprise/membership-guards";
import { isPublicExpertProfile } from "@/lib/profiles/public-profile";

const StandingRowsSchema = z.array(
  z.object({
    verificationStatus: z.nativeEnum(ExpertVerificationStatus),
    deletedAt: z.date().nullable(),
    isAcceptingRequests: z.boolean(),
    bookingMode: z.nativeEnum(BookingMode),
    maxOpenRequests: z.number().int().nullable(),
  }),
);

/** The expert's row as the share-locked read returns it: standing and intake settings. */
export type ExpertStanding = z.infer<typeof StandingRowsSchema>[number];

/**
 * The expert's standing and intake settings (pause, booking mode, open-request
 * cap) read under a share lock, so a profile write waits for this transaction
 * and a door decides on what the row holds now, not on what it read earlier.
 */
export async function readExpertStandingForShare(
  tx: Pick<Tx, "$queryRaw">,
  consultantProfileId: string,
): Promise<ExpertStanding | null> {
  const [row] = StandingRowsSchema.parse(
    await tx.$queryRaw(
      Prisma.sql`SELECT "verificationStatus", "deletedAt", "isAcceptingRequests", "bookingMode", "maxOpenRequests" FROM "ExpertProfile" WHERE "id" = ${consultantProfileId} FOR SHARE`,
    ),
  );
  return row ?? null;
}

/**
 * Refuses a sale for an expert who is not verified or is deleted, reading the
 * profile under a share lock: a reject's profile write waits for this
 * transaction, so the unpaid-sale ending that follows it sees what this wrote.
 * Returns the locked row for a door that also decides on the intake settings.
 */
export async function assertExpertStandsInTx(
  tx: Pick<Tx, "$queryRaw">,
  consultantProfileId: string,
  label: string,
): Promise<ExpertStanding | null> {
  const row = await readExpertStandingForShare(tx, consultantProfileId);
  if (row && !isPublicExpertProfile(row)) throw expertNotVerifiedError(label);
  return row;
}

/**
 * Refuses a request or trial on an organisation's plan whose expert is not its
 * active expert. It writes the membership instead of share-locking it: a removal
 * waiting behind a mere lock would keep its old snapshot and miss this booking,
 * while a write makes it retry. Call it before `assertExpertStandsInTx`.
 */
export async function holdOrgPlanHostInTx(
  tx: Pick<Tx, "$executeRaw">,
  plan: { organizationId: string | null; expertProfileId: string },
  label: string,
): Promise<void> {
  if (!plan.organizationId) return;
  const held =
    await tx.$executeRaw`UPDATE "OrgMembership" SET "status" = "status" WHERE "organizationId" = ${plan.organizationId}::uuid AND "expertProfileId" = ${plan.expertProfileId}::uuid AND "status" = 'ACTIVE' AND "persona" = 'EXPERT'`;
  if (held === 0) throw planWithdrawnError(label);
}

/** The refusal copy each checkout type answers with. */
export const CHECKOUT_LABEL: Record<string, string> = {
  CONSULTATION: "This consultation",
  MENTORSHIP: "This subscription",
  WEBINAR: "This webinar",
  CLASS: "This class",
};

type PlanOwnerTx = Pick<
  Tx,
  "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan"
>;

function readPlanOwner(
  tx: PlanOwnerTx,
  appointmentType: string,
  planId: string,
): Promise<{
  expertProfileId: string | null;
  organizationId: string | null;
} | null> {
  const where = {
    where: { id: planId },
    select: { expertProfileId: true, organizationId: true },
  } as const;
  switch (appointmentType) {
    case "CONSULTATION":
      return tx.consultationPlan.findUnique(where);
    case "MENTORSHIP":
      return tx.mentorshipPlan.findUnique(where);
    case "WEBINAR":
      return tx.webinarPlan.findUnique(where);
    case "CLASS":
      return tx.classPlan.findUnique(where);
    default:
      return Promise.resolve(null);
  }
}

/**
 * The plan's expert, re-read with the sale's write; an ownerless event plan has
 * none. The caller is Serializable, so a removal or suspension from the plan's
 * organisation that crosses this read aborts one of the two.
 */
export async function assertPlanExpertStandsInTx(
  tx: Pick<
    Tx,
    | "consultationPlan"
    | "mentorshipPlan"
    | "webinarPlan"
    | "classPlan"
    | "orgMembership"
    | "$queryRaw"
  >,
  appointmentType: string,
  planId: string,
): Promise<void> {
  const plan = await readPlanOwner(tx, appointmentType, planId);
  if (!plan?.expertProfileId) return;
  const label = CHECKOUT_LABEL[appointmentType] ?? "This booking";
  if (!(await mayDeliverPlan(tx, plan, plan.expertProfileId))) {
    throw planWithdrawnError(label);
  }
  await assertExpertStandsInTx(tx, plan.expertProfileId, label);
}
