/**
 * An operator's void that opens the exit right tells each seated learner once,
 * on real Postgres: a class two outage voids short of the right, with two
 * learners seated. Ops overturning a session recorded as held to expert absent
 * is the third miss; each learner gets one exit bell and one exit email, sent
 * only once the void has committed, and the same change made again sends none.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";

// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));

// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

const mockFlush = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/booking/session-outcome-sweep", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/session-outcome-sweep")
  >("../../../lib/booking/session-outcome-sweep");
  return {
    ...actual,
    flushClassVoidNotices: (
      ...a: Parameters<typeof actual.flushClassVoidNotices>
    ) => {
      mockFlush(...a);
      return actual.flushClassVoidNotices(...a);
    },
  };
});
import prisma from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { seriesLedger } from "../../../lib/booking/class-series";
import { HOUR_MS, seedConsultee, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series.vt";

const DAY_MS = 24 * HOUR_MS;

/** A class with two learners seated and two upcoming sessions lost to outages over the last three days. */
async function seedClassOneMissFromExit() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const learners = [
    await seatClassBuyer(cls, SHAPE),
    await seatClassBuyer(cls, SHAPE),
  ];
  const voided = cls.occurrenceIds.slice(SHAPE.delivered, SHAPE.delivered + 2);
  for (const [i, id] of voided.entries()) {
    const at = new Date(Date.now() - (3 - i) * DAY_MS);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: at,
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: at,
      },
    });
  }
  return {
    host,
    cls,
    learnerIds: learners.map((learner) => learner.userId),
    // Held ten days ago and recorded as delivered.
    held: cls.occurrenceIds[0],
  };
}

const sessionOf = (occurrenceId: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: occurrenceId },
    select: { completionStatus: true, outcome: true },
  });

/** The exit-right bell and email rows written for one user of the class. */
async function exitNotices(appointmentId: string, userId: string) {
  const [bells, emails] = await Promise.all([
    prisma.notificationOutbox.count({
      where: {
        workflowId: "class-exit-available",
        recipients: { has: userId },
      },
    }),
    prisma.emailOutbox.count({
      where: {
        emailType: "CLASS_SESSION_EXIT_AVAILABLE",
        entityRef: `appointment:${appointmentId}`,
        deliveryUserId: userId,
      },
    }),
  ]);
  return { bells, emails };
}

it("ops voiding a held session as expert absent opens the exit right: each seated learner gets one bell and one email after the void commits, and the same change made again sends none", async () => {
  const { host, cls, learnerIds, held } = await seedClassOneMissFromExit();
  const actorUserId = (await seedConsultee()).userId;
  expect(await seriesLedger(prisma, cls.appointmentId)).toMatchObject({
    misses: 2,
    exitRight: false,
  });
  mockFlush.mockClear();
  // What another connection reads of the session when the notices are sent; `then` runs the read at that moment.
  const sessionAtSend: Promise<{ completionStatus: string }>[] = [];
  mockFlush.mockImplementation(() => {
    sessionAtSend.push(sessionOf(held).then((row) => row));
  });
  const voidAsExpertAbsent = () =>
    overturnSessionOutcome({
      occurrenceId: held,
      outcome: "HOST_ABSENT",
      actorUserId,
    });

  await voidAsExpertAbsent();

  expect(await sessionOf(held)).toEqual({
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
  });
  expect(await seriesLedger(prisma, cls.appointmentId)).toMatchObject({
    misses: 3,
    hostMisses: 1,
    exitRight: true,
  });
  expect(mockFlush).toHaveBeenCalledTimes(1);
  expect(mockFlush.mock.calls[0][0]).toMatchObject({
    emails: expect.arrayContaining([
      expect.objectContaining({ emailType: "CLASS_SESSION_EXIT_AVAILABLE" }),
    ]),
  });
  expect(await Promise.all(sessionAtSend)).toEqual([
    { completionStatus: "VOIDED", outcome: "HOST_ABSENT" },
  ]);
  for (const userId of learnerIds) {
    expect(await exitNotices(cls.appointmentId, userId)).toEqual({
      bells: 1,
      emails: 1,
    });
  }
  // The host holds no seat, so the exit right is not theirs to hear of.
  expect(await exitNotices(cls.appointmentId, host.userId)).toEqual({
    bells: 0,
    emails: 0,
  });

  await voidAsExpertAbsent();

  expect(mockFlush).toHaveBeenCalledTimes(1);
  for (const userId of learnerIds) {
    expect(await exitNotices(cls.appointmentId, userId)).toEqual({
      bells: 1,
      emails: 1,
    });
  }
});
