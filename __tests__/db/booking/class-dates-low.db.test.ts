/**
 * The class-dates reminder on real Postgres: a sold class with undated sessions gets one bell and one email
 * for its stage; one with every session dated, an unsold one and a repeat of the run get nothing.
 */
import { expect, it, vi } from "vitest";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).renderedEmailMock(),
);

import {
  hasClassDatesLowWork,
  remindClassDatesLow,
} from "../../../lib/booking/class-dates-low";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";

const DAY_MS = 24 * HOUR_MS;

/** 10:00 today in India. */
const morning = () => {
  const now = new Date();
  now.setUTCHours(4, 30, 0, 0);
  return now;
};

const SHAPE = { price: 120_000, sessions: 3, delivered: 1 };

/** A class under way with three dated sessions, `undated` more that have none, and one paid seat when `sold`. */
async function runningClass(undated: number, sold = true) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const { classPlanId } = await prisma.class.update({
    where: { id: cls.classId },
    data: { schedulingPeriodEndsAt: new Date(Date.now() + 90 * DAY_MS) },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { totalSessions: SHAPE.sessions + undated },
  });
  if (sold) await seatClassBuyer(cls, SHAPE);
  return host.userId;
}

const told = async (userId: string) => ({
  bells: await prisma.notificationOutbox.count({
    where: { workflowId: "class-dates-low", recipients: { has: userId } },
  }),
  emails: await prisma.emailOutbox.count({
    where: {
      emailType: "CLASS_DATES_LOW",
      entityRef: { startsWith: `expert:${userId}:` },
    },
  }),
});

it("tells the host of a sold class with undated sessions once, and nobody else", async () => {
  const owing = await runningClass(3);
  const whole = await runningClass(0);
  const unsold = await runningClass(3, false);
  const run = () =>
    remindClassDatesLow({
      db: prisma,
      now: morning(),
      inTx: (write) => prisma.$transaction(write, { timeout: 15_000 }),
      pastDeadline: () => false,
    });

  expect(await hasClassDatesLowWork(prisma, morning(), () => false)).toBe(true);
  expect((await run()).errors).toEqual([]);
  expect((await run()).errors).toEqual([]);

  expect(await told(owing)).toEqual({ bells: 1, emails: 1 });
  expect(await told(whole)).toEqual({ bells: 0, emails: 0 });
  expect(await told(unsold)).toEqual({ bells: 0, emails: 0 });
});
