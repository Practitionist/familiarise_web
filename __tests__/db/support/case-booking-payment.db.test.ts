/**
 * A case opened from a booking offers a refund on the payment it is about: the booking's one payment
 * on a 1:1, and on a class or webinar only the payment of the person the case is about.
 */
import { expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { readCaseResolution } from "../../../lib/support/case-actions";
import { readCaseWorkspace } from "../../../lib/support/case-workspace";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { seedCase, seedUser } from "../seed";

const GRANTS = { showContact: true, showPayment: true, showErrors: false };

const paymentOnCase = async (
  requesterUserId: string,
  appointmentId: string,
  grants = GRANTS,
) => {
  const { id } = await seedCase(requesterUserId, { appointmentId });
  return (await readCaseWorkspace({ kind: "case", id }, grants))?.payment;
};

const paid = { status: "SUCCEEDED", expiresAt: null } as const;

it("names the plan payment of a case opened on a mentorship, as its session refund does", async () => {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "mentorship",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { ...paid, amount: 100_000 },
    },
  );
  const { id } = await seedCase(learner.userId, {
    appointmentId: booking.appointmentId,
  });
  const ref = { kind: "case", id } as const;

  expect((await readCaseWorkspace(ref, GRANTS))?.payment).toMatchObject({
    id: booking.payment?.id,
    status: "SUCCEEDED",
    rail: "GATEWAY",
  });
  const staff = await seedUser("STAFF");
  expect((await readCaseResolution(id, staff))?.planRefund?.paymentId).toBe(
    booking.payment?.id,
  );
  // A viewer who may not read payments is told of none.
  expect(
    (await readCaseWorkspace(ref, { ...GRANTS, showPayment: false }))?.payment,
  ).toBeNull();
  // The expert's own case is not about the learner's payment.
  expect(await paymentOnCase(host.userId, booking.appointmentId)).toBeNull();
});

it("names only the case person's own payment on a webinar several people paid for", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 50_000 });
  const first = await seedHeldSeat(webinar, paid);
  const second = await seedHeldSeat(webinar, paid);
  const unpaid = await seedHeldSeat(webinar, {
    status: "PENDING",
    expiresAt: futureAt(1, 9),
  });
  const stranger = await seedUser();

  for (const seat of [second, first])
    expect(
      await paymentOnCase(seat.buyer.userId, webinar.appointmentId),
    ).toMatchObject({ id: seat.payment.id });
  // Nothing captured, or no payment of theirs: no refund to offer.
  for (const userId of [unpaid.buyer.userId, stranger.userId])
    expect(await paymentOnCase(userId, webinar.appointmentId)).toBeNull();
});

it("leaves an organisation's case on a shared class without a payment unless its filer paid", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 50_000 });
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${webinar.appointmentId}` },
  });
  const seat = await seedHeldSeat(webinar, paid);
  await prisma.payment.update({
    where: { id: seat.payment.id },
    data: { hostOrganizationId: org.id },
  });
  const operator = await seedUser();
  const { id } = await seedCase(operator.userId, {
    appointmentId: webinar.appointmentId,
    organizationId: org.id,
    ownershipScope: "ORG_OPERATIONS",
  });
  expect(
    (await readCaseWorkspace({ kind: "case", id }, GRANTS))?.payment,
  ).toBeNull();
});

it("names who paid, not the person who asked: the buyer, or the organisation on its own funds", async () => {
  const [host, buyer] = [await seedHost(), await seedLearner()];
  const startsAt = futureAt(6, 9);
  const booking = await seedOneToOne(
    "mentorship",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false, payment: paid },
  );
  const paymentId = booking.payment!.id;
  const org = await prisma.organization.create({
    data: { name: "Paying org", slug: `db-tier-${paymentId}` },
  });
  await prisma.payment.update({
    where: { id: paymentId },
    data: { organizationId: org.id },
  });
  const operator = await seedUser();
  const { id } = await seedCase(operator.userId, {
    organizationId: org.id,
    ownershipScope: "ORG_BILLING",
    subjects: [{ subjectType: "PAYMENT", subjectId: paymentId }],
  });
  const payerName = async () =>
    (await readCaseWorkspace({ kind: "case", id }, GRANTS))?.payment?.payerName;

  const { name } = await prisma.user.findUniqueOrThrow({
    where: { id: buyer.userId },
    select: { name: true },
  });
  expect(await payerName()).toBe(name);

  await prisma.payment.update({
    where: { id: paymentId },
    data: { paymentIntent: `org_wallet_${paymentId}` },
  });
  expect(await payerName()).toBe("Paying org");
});
