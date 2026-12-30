/** @vitest-environment node */

/**
 * The scheduling gauges: each is one `findFirst` over the cohort its sweep
 * reads, oldest first, and its age is the seconds that row is past its due
 * point. A gauge's `where` is the one its sweep's idle probe sends.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({
  ALLOCATION_TX_TIMEOUT_MS: undefined,
  ALLOCATION_TX_MAX_WAIT_MS: undefined,
  __esModule: true,
  default: {},
}));

import { readSchedulingAges } from "@/lib/cron/scheduling-ages";
import { hasAutoCompleteWork } from "@/scripts/appointments/auto-complete-appointments";
import { hasRescheduleProposalWork } from "@/scripts/appointments/expire-reschedule-proposals";
import { hasStaleRequestWork } from "@/scripts/appointments/expire-stale-requests";
import { hasModerationRetryWork } from "@/scripts/cleanup/retry-moderation-enforcement";
import { hasAbandonedPaymentWork } from "@/scripts/payments/cleanup-abandoned-payments";
import { hasUnpaidTrialWork } from "@/scripts/trials/expire-unpaid-trials";

const NOW = new Date("2026-12-17T09:00:00.000Z");
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const secondsAgo = (seconds: number) =>
  new Date(NOW.getTime() - seconds * 1000);
const never = () => false;

interface Read {
  model: string;
  method: string;
  where: Record<string, unknown>;
  orderBy?: unknown;
  select?: Record<string, boolean>;
}

/** A client that records each read; `findFirst` answers the model's row in `rows` (or throws its Error), every other read finds nothing. */
function recordingDb(rows: Record<string, object> = {}) {
  const reads: Read[] = [];
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          async (args: Omit<Read, "model" | "method">) => {
            reads.push({ ...args, model: name, method });
            if (rows[name] instanceof Error) throw rows[name];
            if (method === "findFirst") return rows[name] ?? null;
            return method === "count" ? 0 : [];
          },
      },
    );
  const db = new Proxy(
    {},
    {
      get: (_target, name: string) =>
        name === "$queryRaw" ? async () => [] : model(name),
    },
  );
  return { db: db as never, reads };
}

type Probe = (
  db: never,
  now: Date,
  outOfTime: () => boolean,
) => Promise<boolean>;

/** The `where` a sweep's idle probe sends for `model`; the probe stops once it has read it. */
async function probeWhere(probe: Probe, model: string) {
  const { db, reads } = recordingDb();
  await probe(db, NOW, () => reads.some((read) => read.model === model));
  const read = reads.find((r) => r.model === model);
  if (!read) throw new Error(`the probe never read ${model}`);
  return read.where;
}

/** The `where` the gauges send for `model`. */
async function gaugeWhere(model: string) {
  const { db, reads } = recordingDb();
  await readSchedulingAges(db, NOW, never);
  return reads.find((read) => read.model === model)?.where;
}

const firstArm = (where: Record<string, unknown>) => {
  const arms = where.OR;
  if (!Array.isArray(arms)) throw new Error("the probe's where has no OR");
  return arms[0];
};

const NOTHING_OWED = {
  unpaidTrialHolds: 0,
  rescheduleProposals: 0,
  checkoutHolds: 0,
  staleRequests: 0,
  accessRevocations: 0,
  sessionOutcomes: 0,
};

describe("readSchedulingAges", () => {
  it("reads 0 for every gauge when nothing is owed", async () => {
    const { db, reads } = recordingDb();

    expect(await readSchedulingAges(db, NOW, never)).toEqual(NOTHING_OWED);
    expect(reads.map((read) => `${read.model}.${read.method}`)).toEqual([
      "trial.findFirst",
      "rescheduleRequest.findFirst",
      "payment.findFirst",
      "consultation.findFirst",
      "mentorship.findFirst",
      "streamRevocationOutbox.findFirst",
      "appointmentOccurrence.findFirst",
    ]);
  });

  it.each([
    {
      gauge: "unpaidTrialHolds",
      model: "trial",
      row: {
        paymentDueAt: secondsAgo(40 * MINUTE),
        createdAt: secondsAgo(DAY),
      },
      orderBy: { paymentDueAt: "asc" },
      age: 40 * MINUTE,
    },
    {
      gauge: "unpaidTrialHolds",
      model: "trial",
      // A deadline that was never minted is owed since the trial was requested.
      row: { paymentDueAt: null, createdAt: secondsAgo(3 * HOUR) },
      orderBy: { paymentDueAt: "asc" },
      age: 3 * HOUR,
    },
    {
      gauge: "rescheduleProposals",
      model: "rescheduleRequest",
      row: { expiresAt: secondsAgo(2 * HOUR) },
      orderBy: { expiresAt: "asc" },
      age: 2 * HOUR,
    },
    {
      gauge: "checkoutHolds",
      model: "payment",
      row: { expiresAt: secondsAgo(25 * MINUTE), createdAt: secondsAgo(HOUR) },
      orderBy: { expiresAt: "asc" },
      age: 25 * MINUTE,
    },
    {
      gauge: "checkoutHolds",
      model: "payment",
      // A row with no expiry lapses 35 minutes after it was created.
      row: { expiresAt: null, createdAt: secondsAgo(HOUR) },
      orderBy: { expiresAt: "asc" },
      age: 25 * MINUTE,
    },
    {
      gauge: "staleRequests",
      model: "consultation",
      row: { requestedAt: secondsAgo(50 * HOUR) },
      orderBy: { requestedAt: "asc" },
      age: 2 * HOUR,
    },
    {
      gauge: "staleRequests",
      model: "mentorship",
      row: { requestedAt: secondsAgo(31 * DAY) },
      orderBy: { requestedAt: "asc" },
      age: DAY,
    },
    {
      gauge: "accessRevocations",
      model: "streamRevocationOutbox",
      row: { createdAt: secondsAgo(90 * MINUTE) },
      orderBy: { createdAt: "asc" },
      age: 90 * MINUTE,
    },
    {
      gauge: "sessionOutcomes",
      model: "appointmentOccurrence",
      // Due one hour after the booked end, when the sweep may first decide it.
      row: { endsAt: secondsAgo(4 * HOUR) },
      orderBy: { endsAt: "asc" },
      age: 3 * HOUR,
    },
  ])(
    "$gauge is the age of the oldest $model row, read oldest first",
    async ({ gauge, model, row, orderBy, age }) => {
      const { db, reads } = recordingDb({ [model]: row });

      expect(await readSchedulingAges(db, NOW, never)).toEqual({
        ...NOTHING_OWED,
        [gauge]: age,
      });
      const read = reads.find((r) => r.model === model);
      expect(read?.orderBy).toEqual(orderBy);
      expect(Object.keys(read?.select ?? {})).toEqual(Object.keys(row));
    },
  );

  it("reports the older of an unanswered consultation and an unanswered mentorship request", async () => {
    const { db } = recordingDb({
      consultation: { requestedAt: secondsAgo(49 * HOUR) },
      mentorship: { requestedAt: secondsAgo(30 * DAY + 5 * HOUR) },
    });

    const ages = await readSchedulingAges(db, NOW, never);

    expect(ages.staleRequests).toBe(5 * HOUR);
  });

  it("keeps the gauges read before the budget ran out and leaves the rest out, never as zero", async () => {
    const { db, reads } = recordingDb();

    const ages = await readSchedulingAges(db, NOW, () => reads.length >= 2);

    expect(ages).toStrictEqual({ unpaidTrialHolds: 0, rescheduleProposals: 0 });
    expect(reads.map((read) => read.model)).toEqual([
      "trial",
      "rescheduleRequest",
    ]);
  });

  it("reads nothing, and reports no gauge, when the budget is already spent", async () => {
    const { db, reads } = recordingDb();

    expect(await readSchedulingAges(db, NOW, () => true)).toStrictEqual({});
    expect(reads).toEqual([]);
  });

  it("leaves staleRequests out when only one of its two reads ran", async () => {
    const { db, reads } = recordingDb({
      consultation: { requestedAt: secondsAgo(50 * HOUR) },
    });

    const ages = await readSchedulingAges(db, NOW, () => reads.length >= 4);

    expect(Object.keys(ages)).toEqual([
      "unpaidTrialHolds",
      "rescheduleProposals",
      "checkoutHolds",
    ]);
  });

  it("stops at a read that throws, keeps what it had read, and logs one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, reads } = recordingDb({
      trial: { paymentDueAt: secondsAgo(2 * HOUR), createdAt: secondsAgo(DAY) },
      payment: new Error("canceling statement due to statement timeout"),
    });

    const ages = await readSchedulingAges(db, NOW, never);

    expect(ages).toStrictEqual({
      unpaidTrialHolds: 2 * HOUR,
      rescheduleProposals: 0,
    });
    expect(reads.map((read) => read.model)).toEqual([
      "trial",
      "rescheduleRequest",
      "payment",
    ]);
    expect(warn.mock.calls).toEqual([
      [
        JSON.stringify({
          event: "scheduling-ages-failed",
          gauge: "checkoutHolds",
        }),
      ],
    ]);
    warn.mockRestore();
  });
});

it("expire-stale-requests: with nothing else due, the probe asks for plans whose week closed short", async () => {
  const { db, reads } = recordingDb();

  expect(await hasStaleRequestWork(db, NOW, never)).toBe(false);
  expect(reads).toContainEqual(
    expect.objectContaining({
      model: "expertProfile",
      method: "count",
      where: { mentorshipPlans: expect.anything() },
    }),
  );
});

describe("each gauge reads its sweep's own cohort", () => {
  it("unpaidTrialHolds: the lapsed arm of expire-unpaid-trials", async () => {
    expect(await gaugeWhere("trial")).toEqual(
      firstArm(await probeWhere(hasUnpaidTrialWork, "trial")),
    );
  });

  it("rescheduleProposals: the cohort of reschedule-proposals", async () => {
    expect(await gaugeWhere("rescheduleRequest")).toEqual(
      await probeWhere(hasRescheduleProposalWork, "rescheduleRequest"),
    );
  });

  it("checkoutHolds: a lapsed PENDING payment on a booking abandoned-payments would release", async () => {
    const booking = await probeWhere(hasAbandonedPaymentWork, "appointment");
    const lapsed = (booking.payments as { some: unknown }).some;

    expect(await gaugeWhere("payment")).toEqual({
      AND: [lapsed, { appointment: booking }],
    });
  });

  it("staleRequests: the unanswered arms of expire-stale-requests", async () => {
    expect(await gaugeWhere("consultation")).toEqual(
      firstArm(await probeWhere(hasStaleRequestWork, "consultation")),
    );
    expect(await gaugeWhere("mentorship")).toEqual(
      firstArm(await probeWhere(hasStaleRequestWork, "mentorship")),
    );
  });

  it("accessRevocations: the revocations drain-vendor-revocations takes next", async () => {
    expect(await gaugeWhere("streamRevocationOutbox")).toEqual(
      await probeWhere(hasModerationRetryWork, "streamRevocationOutbox"),
    );
  });

  it("sessionOutcomes: the undecided sessions of auto-complete-appointments", async () => {
    expect(await gaugeWhere("appointmentOccurrence")).toEqual(
      firstArm(await probeWhere(hasAutoCompleteWork, "appointmentOccurrence")),
    );
  });
});
