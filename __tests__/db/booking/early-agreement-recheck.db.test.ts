/**
 * The window-close pass re-decides, in its write, what it judged on the page, on real Postgres: an early stamp needs an
 * agreement that still counts (a live seat that held the session), and a dispute committed after the read holds the row.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { createOrReuseSupportCase } from "../../../lib/support/case-service";
import { intakeFor } from "../seed";
import { HOUR_MS, seedHost } from "./harness";
import {
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";

jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/backoffice/maintenance-gate", () => ({
  ...jest.requireActual("../../../lib/backoffice/maintenance-gate"),
  assertMoneyDoorsOpen: async () => undefined,
}));
jest.mock("../../../lib/data/public-cache", () => ({
  ...jest.requireActual("../../../lib/data/public-cache"),
  purgeReviewSurfaces: jest.fn(),
}));
jest.mock("../../../lib/stream-client", () => ({
  ...jest.requireActual("../../../lib/stream-client"),
  isStreamConfigured: () => false,
}));
jest.mock("../../../lib/stream/event-channel-service", () => ({
  ...jest.requireActual("../../../lib/stream/event-channel-service"),
  removeUsersFromEventChannel: jest.fn(async () => ({ failedUserIds: [] })),
}));
/** Runs once between the pass's page read and its writes. */
const mockAfterRead = { run: null as null | (() => Promise<void>) };
jest.mock("../../../lib/booking/outage-windows", () => {
  const actual = jest.requireActual("../../../lib/booking/outage-windows");
  return {
    ...actual,
    readOverlappingOutages: async (...args: unknown[]) => {
      const run = mockAfterRead.run;
      mockAfterRead.run = null;
      await run?.();
      return actual.readOverlappingOutages(...args);
    },
  };
});
const mockVoidConfirmed = jest.fn();
jest.mock("../../../lib/booking/class-sessions", () => {
  const actual = jest.requireActual("../../../lib/booking/class-sessions");
  return {
    ...actual,
    onClassVoidConfirmed: (...args: unknown[]) => {
      mockVoidConfirmed(...args);
      return actual.onClassVoidConfirmed(...args);
    },
  };
});

import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";

/** A class whose first session the host missed while Priya waited it out: a strong host void, its window still open. */
async function seedOpenHostVoid() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const priya = await seatClassBuyer(cls, SHAPE);
  const omar = await seatClassBuyer(cls, SHAPE);
  const [first] = cls.occurrenceIds;
  const session = await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: new Date(Date.now() - 3 * HOUR_MS),
      voidedAt: new Date(Date.now() - 3 * HOUR_MS),
    },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `occurrence-${first}`,
      appointmentOccurrenceId: first,
      endedAt: session.endsAt,
      endedReason: "session_timeout",
      attendanceSettledAt: new Date(Date.now() - 4 * HOUR_MS),
    },
  });
  await prisma.meetingPresence.create({
    data: {
      meetingId: meeting.id,
      appointmentOccurrenceId: first,
      userId: priya.userId,
      userSessionId: `${priya.userId}-${randomUUID()}`,
      joinedAt: session.startsAt,
      leftAt: session.endsAt,
    },
  });
  return { host, cls, priya, omar, sessionId: first };
}

/** A report on the session, its reason answered an hour ago. */
async function reports(
  userId: string,
  appointmentId: string,
  occurrenceId: string,
  flowReason: string,
) {
  const { supportCase } = await createOrReuseSupportCase(
    intakeFor(userId, {
      category: "NO_SHOW",
      appointmentId,
      appointmentOccurrenceId: occurrenceId,
    }),
  );
  await prisma.supportCase.update({
    where: { id: supportCase.id },
    data: { flowReason, flowReasonAt: new Date(Date.now() - HOUR_MS) },
  });
}

const confirmedAt = async (id: string) =>
  (
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id },
      select: { outcomeConfirmedAt: true },
    })
  ).outcomeConfirmedAt;

const pass = async () => {
  const run = await confirmClosedOutcomes(new Date(), () => false);
  expect(run.errors).toEqual([]);
  return run;
};

beforeEach(() => {
  mockAfterRead.run = null;
  mockVoidConfirmed.mockClear();
});

it("does not stamp early when the only agreeing seat is removed between the page read and the write, and stamps on another valid agreement", async () => {
  const { host, cls, priya, omar, sessionId } = await seedOpenHostVoid();
  await reports(priya.userId, cls.appointmentId, sessionId, "provider_no_show");
  // The page reads Priya's agreement; the host removes her before the write.
  mockAfterRead.run = async () => {
    const removed = await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: priya.userId,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
    expect(removed).not.toBeNull();
  };

  await pass();

  expect(mockAfterRead.run).toBeNull();
  expect(await confirmedAt(sessionId)).toBeNull();
  expect(mockVoidConfirmed).not.toHaveBeenCalled();
  // Unconfirmed, the void is not in the refund cohort.
  expect((await settleCancelledSessionForOne(sessionId)).scanned).toBe(0);

  // A later pass reads the removal: nothing counts, so the window runs.
  await pass();
  expect(await confirmedAt(sessionId)).toBeNull();

  await reports(omar.userId, cls.appointmentId, sessionId, "provider_no_show");
  await pass();
  expect(await confirmedAt(sessionId)).not.toBeNull();
  expect(mockVoidConfirmed).toHaveBeenCalledTimes(1);
});

it("does not stamp when a counted dispute commits between the page read and the write", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const priya = await seatClassBuyer(cls, SHAPE);
  const [first] = cls.occurrenceIds;
  // A strong learner absence whose window closed an hour ago: the host waited, Priya never came.
  const session = await prisma.appointmentOccurrence.update({
    where: { id: first },
    data: {
      outcome: "LEARNER_ABSENT",
      outcomeAt: new Date(Date.now() - 49 * HOUR_MS),
    },
  });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `occurrence-${first}`,
      appointmentOccurrenceId: first,
      endedAt: session.endsAt,
      endedReason: "session_timeout",
      attendanceSettledAt: new Date(Date.now() - 50 * HOUR_MS),
    },
  });
  await prisma.meetingPresence.create({
    data: {
      meetingId: meeting.id,
      appointmentOccurrenceId: first,
      userId: host.userId,
      userSessionId: `${host.userId}-${randomUUID()}`,
      joinedAt: session.startsAt,
      leftAt: session.endsAt,
    },
  });
  // Priya's "I attended", answered inside the window, commits after the page read.
  mockAfterRead.run = async () => {
    const { supportCase } = await createOrReuseSupportCase(
      intakeFor(priya.userId, {
        category: "NO_SHOW",
        appointmentId: cls.appointmentId,
        appointmentOccurrenceId: first,
      }),
    );
    await prisma.supportCase.update({
      where: { id: supportCase.id },
      data: {
        flowReason: "attendee_attended",
        flowReasonAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });
  };

  const run = await pass();

  expect(mockAfterRead.run).toBeNull();
  expect(run.disputed).toBe(0);
  expect(await confirmedAt(first)).toBeNull();
  // The next pass reads the dispute and lists it for ops.
  expect((await pass()).disputed).toBeGreaterThanOrEqual(1);
  expect(await confirmedAt(first)).toBeNull();
});
