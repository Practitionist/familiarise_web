/**
 * @vitest-environment node
 */

/**
 * A confirmed expert no-show reopens a live plan for 7 days after the later of
 * its stored end and the confirmation, so a miss confirmed after the end can
 * still be retaken; a plan that is not live, or whose money already went back,
 * is not extended, and the strike and the notices stand either way, saying
 * what happens to the session's money.
 */
import { beforeEach, expect, it, vi } from "vitest";
const stagePlanSessionNotices = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      emailType: "PLAN_SESSION_MISSED",
      bells: [],
      emails: [],
    };
  }),
);
vi.mock("@/lib/booking/plan-session-notices", () => ({
  stagePlanSessionNotices: (...a: unknown[]) =>
    stagePlanSessionNotices(...(a as [])),
}));

// A live plan, or one whose session the close already priced, owes no late refund here.
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  driveRefundOwed: vi.fn(),
  stampOwedOrHeld: vi.fn(),
}));

import { applyPlanNoShowTx } from "@/lib/booking/plan-no-show";

const DAY = 86_400_000;
type CopyFor = (
  side: string,
  when: (at: Date) => string,
) => { subject: string; lines: string[] };
const NOW = new Date("2026-02-02T10:00:00.000Z");
const STORED_END = new Date("2026-02-01T18:30:00.000Z");

type Money = {
  refundOwedKey: string | null;
  refunds: { dedupeKey: string | null; status: string }[];
  disputes: { status: string; deductedAmountPaise: number | null }[];
};
const clean: Money = { refundOwedKey: null, refunds: [], disputes: [] };

function txFor(status: string, planEndsAt: Date, money: Money = clean) {
  return {
    appointmentOccurrence: {
      findUnique: vi.fn(async function () {
        return {
          id: "occ-4",
          appointmentId: "appt-1",
          startsAt: new Date("2026-01-31T10:00:00.000Z"),
          endsAt: new Date("2026-01-31T11:00:00.000Z"),
          completionStatus: "VOIDED",
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: NOW,
          appointment: {
            organizationId: null,
            payments: [money],
            mentorship: {
              id: "sub-1",
              status,
              planEndsAt,
              schedulingPeriodStartsAt: new Date("2026-01-05T00:00:00.000Z"),
              schedulingTimezone: "UTC",
              requestedBy: { userId: "u-learner" },
              mentorshipPlan: {
                title: "Weekly",
                durationInMonths: 1,
                expertProfileId: "cp-1",
                expertProfile: { userId: "u-expert" },
              },
            },
          },
        };
      }),
    },
    systemEvent: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async function (_arg: unknown) {
        return {};
      }),
    },
    maintenanceWindow: { findMany: vi.fn(async () => []) },
    platformIncident: { findMany: vi.fn(async () => []) },
    mentorship: {
      // The plan has no renewal.
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
  };
}

beforeEach(() => stagePlanSessionNotices.mockClear());

it.each([
  {
    case: "confirmed before the stored end",
    status: "APPROVED",
    end: new Date(NOW.getTime() + 3 * DAY),
    money: clean,
    newEnd: new Date(NOW.getTime() + 10 * DAY),
    closed: null,
  },
  {
    case: "confirmed a day after the stored end",
    status: "APPROVED",
    end: STORED_END,
    money: clean,
    newEnd: new Date(NOW.getTime() + 7 * DAY),
    closed: null,
  },
  {
    // Its cancel had priced the session: the void was already final then.
    case: "a cancelled plan that had refunded it",
    status: "CANCELLED",
    prior: "final",
    end: STORED_END,
    money: clean,
    newEnd: null,
    closed:
      /refunded when your plan was cancelled|was cancelled, and the learner was refunded/,
  },
  {
    case: "a plan whose payment dispute was lost",
    status: "APPROVED",
    end: STORED_END,
    money: {
      ...clean,
      disputes: [{ status: "LOST", deductedAmountPaise: 600_000 }],
    },
    newEnd: null,
    closed: /already been returned|less anything already returned/,
  },
  {
    case: "a plan whose session refund is owed",
    status: "APPROVED",
    end: STORED_END,
    money: { ...clean, refundOwedKey: "plan-end:sub-1:pay:pay-1" },
    newEnd: null,
    closed: /already been returned|less anything already returned/,
  },
])(
  "$case: the plan ends at $newEnd",
  async ({ status, end, money, newEnd, closed, prior }) => {
    const tx = txFor(status, end, money);

    await applyPlanNoShowTx(tx as never, {
      occurrenceId: "occ-4",
      now: NOW,
      prior: prior === "final" ? "final" : "open",
    });

    expect(tx.mentorship.updateMany.mock.calls).toEqual(
      newEnd
        ? [
            [
              {
                where: { id: "sub-1", status: "APPROVED", planEndsAt: end },
                data: { planEndsAt: newEnd },
              },
            ],
          ]
        : [],
    );
    // The strike, and the session's once-only marker.
    expect(
      tx.systemEvent.create.mock.calls.map(
        ([arg]) =>
          (arg as { data: { correlationId: string } }).data.correlationId,
      ),
    ).toEqual(["expert-reliability:cp-1", "plan-no-show:occ-4"]);
    expect(stagePlanSessionNotices).toHaveBeenCalledTimes(1);
    // Both sides read the plan's actual new end, or no retake promised.
    const [[, staged]] = stagePlanSessionNotices.mock.calls as unknown as [
      [unknown, { copyFor: CopyFor }],
    ];
    for (const side of ["learner", "host"]) {
      const copy = staged.copyFor(side, (d) => d.toISOString());
      const text = [copy.subject, ...copy.lines].join(" ");
      expect(text.includes(`now runs until ${newEnd?.toISOString()}`)).toBe(
        newEnd !== null,
      );
      // A plan left closed never says the session is back on it, and says why it stays closed.
      expect(/back on your plan|went back to/.test(text)).toBe(newEnd !== null);
      expect(text).toMatch(closed ?? /now runs until/);
    }
  },
);
