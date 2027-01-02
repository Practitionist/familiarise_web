/** @vitest-environment node */
/**
 * A sponsor's wallet paid ₹4,720.00 for its member's four-session class seat. The host dates session 4 on a day the
 * class did not promise; the member gives it back, and that session's ₹1,180.00 returns to the sponsor's wallet.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

import { PRICE, sponsoredBy, WALLET } from "./harness-member-paid";
import { walletOf } from "./harness-extra-session";
import { book, type CheckoutBody } from "./harness-mentorship-limit";
import { addClassSessions } from "../../../lib/booking/class-session-add";
import { readHostedClass } from "../../../lib/booking/class-sessions";
import {
  giveUpMovedSession,
  readSeatAddedSessions,
} from "../../../lib/booking/moved-session-share";
import { readSeatOrder } from "../../../lib/booking/seat-session-refund";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "../booking/harness-class-series";

runAsRegisteredPlatform();

it("returns the session's price to the sponsor's wallet, once, and says so to the member", async () => {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const cls = await seedClassUnderWay(host, {
    price: 400_000,
    sessions: 4,
    delivered: 0,
  });
  const startsAt = futureAt(20, 9);
  const { classPlanId } = await prisma.class.update({
    where: { id: cls.classId },
    data: {
      schedulingTimezone: "UTC",
      schedulingPeriodEndsAt: futureAt(60, 9),
      // The day before the one the host will add.
      promisedTimes: [((startsAt.getUTCDay() + 6) % 7) * 1440 + 540],
    },
    select: { classPlanId: true },
  });
  const member = await sponsoredBy("WALLET", {
    limit: 10,
    terms: { overageBehavior: "CHARGE_ORG" },
  });
  await book(
    member,
    (await classCheckoutInput(
      { ...cls, classPlanId },
      randomUUID(),
    )) as CheckoutBody,
  );
  expect(await walletOf(member)).toBe(WALLET - 4 * PRICE);
  await prisma.appointmentOccurrence.delete({
    where: { id: cls.occurrenceIds[3] },
  });

  const hosted = await readHostedClass(cls.appointmentId);
  if (!hosted.found) throw new Error("no class");
  const answer = await addClassSessions({
    hosted,
    starts: [startsAt],
    actorUserId: host.userId,
    viewer: { zone: "UTC", own: true },
    stillHost: async () => true,
  });
  const occurrenceId = answer!.added[0].occurrenceId;

  const order = await readSeatOrder(prisma, cls.appointmentId, member.userId);
  const offer = async () =>
    (await readSeatAddedSessions(prisma, cls.appointmentId, order)).map(
      (session) => session.share,
    );
  expect(await offer()).toEqual([
    { amountPaise: PRICE, credit: false, toOrganisation: true, taken: null },
  ]);
  const giveBack = () =>
    giveUpMovedSession({
      appointmentId: cls.appointmentId,
      occurrenceId,
      userId: member.userId,
      shown: { amountPaise: PRICE, credit: false },
    });
  await giveBack();
  await giveBack();

  expect(await walletOf(member)).toBe(WALLET - 3 * PRICE);
  expect(await offer()).toMatchObject([
    { amountPaise: PRICE, toOrganisation: true, taken: "refunded" },
  ]);
});
