/**
 * Tells an expert that a mentorship of theirs can't be bought because none of its sessions fits in the next 90 days:
 * one bell and one email, then at most one of each a week however many buyers, plans or requests meet it. It runs after the buyer's
 * answer, never changes it, and never says that somebody tried.
 */
import { scheduleAfter } from "@/lib/api/after-safe";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { PLAN_START_HORIZON_DAYS } from "@/lib/booking/lead-time";
import { planClientsFull } from "@/lib/booking/plan-demand";
import { goHref } from "@/lib/dashboard/go";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  notificationScope,
  NOVU_WORKFLOWS,
  type AnnouncementPayload,
} from "@/lib/novu/workflows";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma, { type Tx } from "@/lib/prisma";
import { sessionLengthLabel } from "@/lib/scheduling/no-free-time";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const CLAIM_SCOPE = "plan.no-free-time";
const QUIET_MS = 7 * 86_400_000;
const OP = "booking.no-free-time-notice";

/** Call it only for a buyer who was refused because no start in reach has free time. Never throws. */
export function tellExpertNoFreeTime(
  mentorshipPlanId: string,
  buyer: { id: string; role?: string | null },
): Promise<void> {
  if (isBackofficeRole(buyer.role)) return Promise.resolve();
  return scheduleAfter(() => stageOnceAWeek(mentorshipPlanId, buyer.id), OP);
}

async function stageOnceAWeek(
  mentorshipPlanId: string,
  buyerId: string,
): Promise<void> {
  const plan = await prisma.mentorshipPlan.findUnique({
    where: { id: mentorshipPlanId },
    select: {
      title: true,
      pricePaise: true,
      sessionDurationInHours: true,
      status: true,
      archivedAt: true,
      expertProfile: {
        select: {
          id: true,
          userId: true,
          isAcceptingRequests: true,
          verificationStatus: true,
          deletedAt: true,
        },
      },
    },
  });
  const expert = plan?.expertProfile;
  if (!expert || expert.userId === buyerId) return;
  // Only what hours alone would put back on sale.
  const onSale =
    plan.status === "PUBLISHED" &&
    !plan.archivedAt &&
    !expert.deletedAt &&
    expert.verificationStatus === "VERIFIED" &&
    expert.isAcceptingRequests;
  const now = new Date();
  // Hours belong to the expert, not to a plan, so one claim covers every plan they sell.
  const claim = {
    scope: CLAIM_SCOPE,
    key: expert.id,
    userId: expert.userId,
  };
  if (
    !onSale ||
    (await prisma.idempotencyRecord.count({
      where: { ...claim, expiresAt: { gt: now } },
    })) > 0 ||
    (await planClientsFull(prisma, expert.id, now))
  ) {
    return;
  }

  const price =
    plan.pricePaise > 0
      ? formatCurrencyAmountDroppingZeroFraction(
          plan.pricePaise,
          SETTLEMENT_CURRENCY,
        )
      : "free";
  const length = sessionLengthLabel(
    Math.round(plan.sessionDurationInHours * 60),
  );
  const title = "A mentorship of yours can't be bought";
  const line = `Your ${price} mentorship “${plan.title}” can't be bought, because you have no free time for its ${length} sessions in the next ${PLAN_START_HORIZON_DAYS} days.`;
  const href = goHref("expert", "availability");
  const email = {
    expertUserId: expert.userId,
    subject: title,
    line,
    actionLabel: "Add hours",
    href,
  };
  // Loaded here so the email stack stays out of the page's read.
  const { prepareMentorshipNoFreeTimeEmail, stageMentorshipNoFreeTimeEmail } =
    await import("@/lib/email/senders/booking");
  const rendered = await prepareMentorshipNoFreeTimeEmail(email);
  const staged = await prisma.$transaction(async (tx) => {
    if (!(await takeWeek(tx, claim, now))) return null;
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
      recipients: [expert.userId],
      payload: {
        ...notificationScope(null),
        title,
        content: `${line} Add hours.`,
        linkUrl: `${getAppUrl()}${href}`,
      } satisfies AnnouncementPayload & ReturnType<typeof notificationScope>,
      dedupeKey: `${CLAIM_SCOPE}:${expert.id}:${now.getTime()}`,
      entityRef: `expert:${expert.id}`,
    });
    const rows = await stageMentorshipNoFreeTimeEmail(tx, email, rendered);
    return { bell, rows };
  });
  if (!staged) return;
  await flushNotificationsAfter(
    {
      bells: [staged.bell],
      emails: [{ rows: staged.rows, emailType: "MENTORSHIP_NO_FREE_TIME" }],
    },
    OP,
  );
}

/** Takes the expert's week, which commits with the bell and the email: of two refusals at once, the second waits here and gets none. */
async function takeWeek(
  tx: Pick<Tx, "idempotencyRecord">,
  claim: { scope: string; key: string; userId: string },
  now: Date,
): Promise<boolean> {
  const week = {
    completedAt: now,
    expiresAt: new Date(now.getTime() + QUIET_MS),
  };
  const first = await tx.idempotencyRecord.createMany({
    data: { ...claim, ...week, requestHash: claim.key },
    skipDuplicates: true,
  });
  if (first.count > 0) return true;
  // The cleanup may not have removed last time's claim yet.
  const again = await tx.idempotencyRecord.updateMany({
    where: { ...claim, expiresAt: { lte: now } },
    data: week,
  });
  return again.count > 0;
}
