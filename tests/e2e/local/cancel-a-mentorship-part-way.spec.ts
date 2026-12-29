import { appointmentDetailScreen } from "../screens/appointment-detail";
import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { requestsScreen } from "../screens/requests";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { refundedAtGateway, showStandInSheet } from "../support/gateway";
import { journal, owedToExpert } from "../support/ledger";
import { payAtCheckout } from "../support/paying";
import { MENTEE, MENTOR, PAID_MENTORSHIP } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const HOUR_MS = 60 * 60 * 1000;
const mentorship = () =>
  db.mentorship.findFirstOrThrow({
    where: { mentorshipPlan: { title: PAID_MENTORSHIP.title } },
    select: {
      status: true,
      sessionsTotal: true,
      appointment: {
        select: {
          id: true,
          occurrences: { select: { id: true, completionStatus: true } },
          payments: {
            select: {
              id: true,
              paymentStatus: true,
              amountPaise: true,
              gatewayPaymentId: true,
              refunds: { select: { status: true, amountPaise: true } },
            },
          },
        },
      },
    },
  });
const payment = async () => (await mentorship()).appointment?.payments[0];

/** A run cannot wait for a session, so this writes what the hourly check leaves of one that was held. */
async function theSessionWasHeld(occurrenceId: string): Promise<void> {
  const endedAt = new Date(Date.now() - 2 * HOUR_MS);
  await db.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt: new Date(endedAt.getTime() - HOUR_MS),
      endsAt: endedAt,
      completionStatus: "COMPLETED",
      completedAt: endedAt,
      outcome: "HELD",
      outcomeAt: endedAt,
      deliveredMinutes: 60,
      lostMinutes: 0,
    },
  });
}

test.afterAll(() => db.$disconnect());

test("a learner stops a mentorship after its first session: that one is paid for, and the three left come back", async ({
  page,
  anotherPerson,
}) => {
  const mentor = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: MENTOR.email } },
    select: { id: true },
  });
  const home = await signInAs(page, MENTEE);

  await showStandInSheet(page);
  await page.goto(`/explore/experts/${mentor.id}`);
  const profile = expertProfileScreen(page);
  await profile.startMentorship();
  await profile.reviewAndCheckOut();
  await expect(checkoutScreen(page).mentorshipSummary).toContainText(
    "₹4,000.00",
  );
  await payAtCheckout(page, {
    amountPaise: PAID_MENTORSHIP.pricePaise,
    booked: "Paid — your sessions will be scheduled",
  });
  expect(await payment()).toMatchObject({
    paymentStatus: "SUCCEEDED",
    amountPaise: BigInt(PAID_MENTORSHIP.pricePaise),
    refunds: [],
  });
  await expect.poll(() => owedToExpert(db, mentor.id)).toBe(320_000);

  // The expert places the first week, which starts the plan.
  const theirPage = await anotherPerson();
  await signInAs(theirPage, MENTOR, "expert");
  const inbox = requestsScreen(theirPage);
  await inbox.open();
  await inbox.showMentorships();
  await inbox.placeThisWeek(PAID_MENTORSHIP.title);
  await expect
    .poll(async () => (await mentorship()).appointment?.occurrences.length)
    .toBe(1);
  const placed = await mentorship();
  expect(placed.status).toBe("APPROVED");
  expect(placed.sessionsTotal).toBe(PAID_MENTORSHIP.totalSessions);
  await theSessionWasHeld(placed.appointment?.occurrences[0]?.id ?? "");

  const detail = appointmentDetailScreen(page);
  await detail.open(home, placed.appointment?.id ?? "");
  await expect(detail.heading(PAID_MENTORSHIP.title)).toBeVisible();
  await detail.askToCancel();
  const mine = appointmentsScreen(page);
  await expect(mine.cancelDialog).toContainText(
    "You'll be refunded ~₹3,000.00 (100% of the price of the sessions not held yet).",
  );
  await mine.confirmCancel();
  await expect(mine.cancelledNotice).toBeVisible();

  await expect
    .poll(async () => (await payment())?.refunds)
    .toEqual([{ status: "SUCCEEDED", amountPaise: BigInt(300_000) }]);
  expect((await mentorship()).status).toBe("CANCELLED");
  const refunded = await payment();
  expect(await refundedAtGateway(refunded?.gatewayPaymentId ?? "")).toEqual([
    300_000,
  ]);
  await expect
    .poll(() => journal(db, { paymentId: refunded?.id, kind: "REFUND" }))
    .toEqual({
      GATEWAY_CLEARING: -300_000,
      EXPERT_PAYABLE: 240_000,
      PLATFORM_FEE: 60_000,
    });
  // ₹800 stays with the expert: 80% of the ₹1,000 session that was held.
  expect(await owedToExpert(db, mentor.id)).toBe(80_000);

  await page.goto(home);
  await mine.open();
  await mine.showTab("Cancelled");
  await expect(mine.booking(PAID_MENTORSHIP.title)).toBeVisible();
  await expect(mine.listed("₹3,000.00 refunded")).toBeVisible();
});
