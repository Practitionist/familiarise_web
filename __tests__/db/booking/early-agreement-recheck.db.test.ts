/**
 * The window-close pass re-decides, in its write, what it judged on the page, on real Postgres: an early stamp needs an
 * agreement that still counts (a live seat that held the session), and a dispute committed after the read holds the row.
 */
import { HOUR_MS, seedHost } from "./harness";
import {
  closedLearnerAbsence,
  confirmedAt,
  fileReport,
  openHostVoid,
} from "./harness-verdicts";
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
/** Runs once between the read and the writes of the page holding `forId`, with that row as the page read it. */
type PageRow = { id: string; supportCases: { flowReason: string | null }[] };
const mockAfterRead = {
  forId: "",
  run: null as null | ((row: PageRow) => Promise<void>),
};
jest.mock("../../../lib/booking/outage-windows", () => {
  const actual = jest.requireActual("../../../lib/booking/outage-windows");
  return {
    ...actual,
    readOverlappingOutages: async (db: unknown, rows: PageRow[]) => {
      const row = rows.find((r) => r.id === mockAfterRead.forId);
      const run = mockAfterRead.run;
      if (row && run) {
        mockAfterRead.run = null;
        await run(row);
      }
      return actual.readOverlappingOutages(db, rows);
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
  await openHostVoid(first, priya.userId);
  const session = { appointmentId: cls.appointmentId, occurrenceId: first };
  return { host, cls, priya, omar, session, sessionId: first };
}

/** One window-close pass over the shared database; only this suite's rows are asserted on. */
const pass = async (sessionId: string) => {
  const run = await confirmClosedOutcomes(new Date(), () => false);
  expect(run.errors.filter((e) => e.includes(sessionId))).toEqual([]);
  return run;
};

const voidConfirmedFor = (occurrenceId: string) =>
  mockVoidConfirmed.mock.calls.filter(
    ([, args]) =>
      (args as { occurrenceId: string }).occurrenceId === occurrenceId,
  ).length;

beforeEach(() => {
  mockAfterRead.run = null;
  mockAfterRead.forId = "";
  mockVoidConfirmed.mockClear();
});

it("does not stamp early when the only agreeing seat is removed between the page read and the write, and stamps on another valid agreement", async () => {
  const { host, cls, priya, omar, session, sessionId } =
    await seedOpenHostVoid();
  const anHourAgo = new Date(Date.now() - HOUR_MS);
  await fileReport(priya.userId, session, "provider_no_show", anHourAgo);
  // The page reads Priya's agreement; the host removes her before the write.
  mockAfterRead.forId = sessionId;
  mockAfterRead.run = async (read) => {
    expect(read.supportCases.map((c) => c.flowReason)).toEqual([
      "provider_no_show",
    ]);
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

  await pass(sessionId);

  expect(mockAfterRead.run).toBeNull();
  expect(await confirmedAt(sessionId)).toBeNull();
  expect(voidConfirmedFor(sessionId)).toBe(0);
  // Unconfirmed, the void is not in the refund cohort.
  expect((await settleCancelledSessionForOne(sessionId)).scanned).toBe(0);

  // A later pass reads the removal: nothing counts, so the window runs.
  await pass(sessionId);
  expect(await confirmedAt(sessionId)).toBeNull();

  await fileReport(omar.userId, session, "provider_no_show", anHourAgo);
  await pass(sessionId);
  expect(await confirmedAt(sessionId)).not.toBeNull();
  expect(voidConfirmedFor(sessionId)).toBe(1);
});

it("does not stamp when a counted dispute commits between the page read and the write", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, SHAPE);
  const priya = await seatClassBuyer(cls, SHAPE);
  const [first] = cls.occurrenceIds;
  // A strong learner absence whose window closed an hour ago: the host waited, Priya never came.
  await closedLearnerAbsence(first, host.userId);
  // Priya's "I attended", answered inside the window, commits after a page read that saw no report.
  mockAfterRead.forId = first;
  mockAfterRead.run = async (read) => {
    expect(read.supportCases).toEqual([]);
    await fileReport(
      priya.userId,
      { appointmentId: cls.appointmentId, occurrenceId: first },
      "attendee_attended",
      new Date(Date.now() - 2 * HOUR_MS),
    );
  };

  await pass(first);

  expect(mockAfterRead.run).toBeNull();
  expect(await confirmedAt(first)).toBeNull();
  // The next pass reads the dispute on the row and leaves it for ops.
  let reread: PageRow | null = null;
  mockAfterRead.forId = first;
  mockAfterRead.run = async (read) => {
    reread = read;
  };
  await pass(first);
  expect(reread!.supportCases.map((c) => c.flowReason)).toEqual([
    "attendee_attended",
  ]);
  expect(await confirmedAt(first)).toBeNull();
});
