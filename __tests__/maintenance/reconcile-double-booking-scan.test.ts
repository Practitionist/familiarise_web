/**
 * @jest-environment node
 */

/**
 * The double-booking scan reads what the rest of the system counts as holding
 * an expert's time: an occurrence that still occupies (not soft-deleted, not
 * host-cancelled, not CANCELLED) on a booking that is not a dead hold, judged
 * on one clock for the run. A true overlap among those rows is still a finding.
 */

jest.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    appointmentOccurrence: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    appointment: { findMany: jest.fn().mockResolvedValue([]) },
    systemEvent: { findFirst: jest.fn().mockResolvedValue(null) },
    $disconnect: jest.fn(),
  };
  return { __esModule: true, default: db };
});

jest.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  LONG_JOB_TTL_MS: 1,
  withCronLock: (_key: string, _opts: unknown, fn: () => unknown) => fn(),
}));

const reportSentryMessage = jest.fn();
jest.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: jest.fn(),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));
jest.mock("../../lib/observability/standing-finding", () => ({
  __esModule: true,
  reportStandingFinding: async (_args: unknown, report: () => void) => {
    report();
    return true;
  },
}));
const recordSystemErrorSafe = jest.fn();
jest.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemErrorSafe: (...a: unknown[]) => recordSystemErrorSafe(...a),
}));

import prisma from "../../lib/prisma";
import { reconcileOccurrenceAvailability } from "../../scripts/appointments/reconcile-occurrence-availability";
import {
  buildDeadHoldFilter,
  OCCUPYING_OCCURRENCE_WHERE,
} from "../../utils/scheduling-engine/occupancyPolicy";

const occurrenceFindMany = prisma.appointmentOccurrence.findMany as jest.Mock;

type ScanRead = {
  orderBy?: unknown;
  where: {
    endsAt: { gt: Date };
    startsAt: { lt: Date };
    appointment: { AND: unknown[] };
  };
};

/** The scan's page read is the one ordered by start and id; the tentative-clear cohort is not ordered. */
function scanRead(): ScanRead {
  const read = occurrenceFindMany.mock.calls
    .map(([args]) => args as ScanRead)
    .find((args) => Array.isArray(args.orderBy));
  if (!read) throw new Error("the double-booking scan did not read");
  return read;
}

const host = { id: "ep-1", user: { id: "u-host", name: "Hannah" } };

/** An hour-long session of the host's own consultation plan. */
function session(id: string, startsAt: string) {
  const start = new Date(startsAt);
  return {
    id,
    appointmentId: `apt-${id}`,
    startsAt: start,
    endsAt: new Date(start.getTime() + 60 * 60_000),
    appointment: {
      consultation: { consultationPlan: { expertProfile: host } },
      mentorship: null,
      webinar: null,
      class: null,
      trial: null,
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  occurrenceFindMany.mockResolvedValue([]);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

it("reads only occurrences that still hold their time", async () => {
  await reconcileOccurrenceAvailability();

  // A host-cancelled class session keeps its row and frees its time.
  expect(scanRead().where).toMatchObject(OCCUPYING_OCCURRENCE_WHERE);
});

it("subtracts dead holds on the same clock the scan's window uses", async () => {
  await reconcileOccurrenceAvailability();

  const { where } = scanRead();
  const now = where.endsAt.gt;
  // A lapsed pay-link no longer holds its time, so a rebooking over it is not a finding.
  expect(where.appointment.AND).toContainEqual({
    NOT: buildDeadHoldFilter(now),
  });
  expect(where.startsAt.lt.getTime() - now.getTime()).toBe(
    60 * 24 * 60 * 60 * 1000,
  );
});

it("still reports a true overlap between the rows it reads", async () => {
  // An unpaid but committed hold and a confirmed session at the same hour.
  occurrenceFindMany.mockImplementation(async (args: ScanRead) =>
    Array.isArray(args.orderBy)
      ? [
          session("confirmed", "2027-01-11T04:30:00Z"),
          session("held", "2027-01-11T04:30:00Z"),
        ]
      : [],
  );

  const result = await reconcileOccurrenceAvailability();

  expect(result.doubleBookingsDetected).toBe(1);
  expect(result.doubleBookings[0]).toMatchObject({
    consultantId: "u-host",
    appointments: ["apt-confirmed", "apt-held"],
  });
  expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
  expect(reportSentryMessage).toHaveBeenCalledTimes(1);
});
