/**
 * @vitest-environment node
 */

// Invariant: the booked notice after a top-up names the next live session, never a past or cancelled one.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "./setup.vt";

const mockStageBooked = vi.hoisted(() =>
  vi.fn().mockResolvedValue([{ staged: null }]),
);
const mockStageStarted = vi.hoisted(() =>
  vi.fn().mockResolvedValue([{ staged: "email" }]),
);
vi.mock("@/lib/email/senders/booking", () => ({
  stageAppointmentBookedEmail: (...args: unknown[]) => mockStageBooked(...args),
  stageSubscriptionLifecycleEmailOrAbort: (...args: unknown[]) =>
    mockStageStarted(...args),
}));
import {
  notifyAppointmentBooked,
  notifyAppointmentPartiallyScheduled,
  notifySubscriptionStarted,
} from "@/lib/novu";
import { stageAllocationNotices } from "@/lib/booking/allocation/notify";
import type { Tx } from "@/lib/prisma";
import { matchesWhere, type Where } from "../fixtures/mem-db.vt";

const DAY = 24 * 3600_000;
const row = (offsetDays: number, completionStatus: string) => ({
  startsAt: new Date(Date.now() + offsetDays * DAY),
  completionStatus,
  isTentative: false,
  deletedAt: null,
});
const OCCURRENCES = [
  row(-7, "COMPLETED"),
  row(-1, "SCHEDULED"),
  row(2, "CANCELLED"),
  row(5, "SCHEDULED"),
];

type OccurrenceWhere = {
  completionStatus?: { in: string[] };
  startsAt?: { gte: Date };
  isTentative?: boolean;
};

/** The plan's status history; by default it was approved before, so a run is a re-allocation. */
let history: Array<{ fromStatus: string; toStatus: string }> = [
  { fromStatus: "PENDING", toStatus: "APPROVED" },
  { fromStatus: "APPROVED", toStatus: "APPROVED" },
];

const tx = {
  // Earlier rows exist: these runs are top-ups, never a first placement.
  appointmentOccurrence: { count: async () => 1 },
  bookingStatusHistory: {
    findMany: async (args: { where: Where; take?: number }) =>
      history
        .map((h) => ({ entity: "MENTORSHIP", entityId: "sub-1", ...h }))
        .filter((h) => matchesWhere(h, args.where))
        .slice(0, args.take),
  },
  mentorship: {
    findUnique: async (args: {
      select: {
        appointment: { select: { occurrences: { where: OccurrenceWhere } } };
      };
    }) => {
      const where = args.select.appointment.select.occurrences.where;
      const live = OCCURRENCES.filter(
        (o) =>
          (!where.completionStatus ||
            where.completionStatus.in.includes(o.completionStatus)) &&
          (!where.startsAt || o.startsAt >= where.startsAt.gte) &&
          (where.isTentative === undefined ||
            o.isTentative === where.isTentative),
      ).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
      return {
        mentorshipPlan: {
          title: "Weekly coaching",
          expertProfile: { user: { id: "consultant-1", name: "Host" } },
        },
        requestedBy: { user: { id: "consultee-1", name: "Buyer" } },
        appointment: {
          id: "appt-1",
          organizationId: null,
          occurrences: live.slice(0, 1),
        },
      };
    },
  },
} as unknown as Tx;

it("names the next live session on a subscription top-up", async () => {
  await stageAllocationNotices(tx, "subscription", "sub-1");

  const payload = (notifyAppointmentBooked as Mock).mock.calls[0][1];
  expect(payload.dateTime).toBe(OCCURRENCES[3].startsAt.toISOString());
});

it("keys each placement batch apart, so week two is not deduplicated into week one", async () => {
  (notifyAppointmentBooked as Mock).mockClear();
  const week = (days: number) => [`occ-week-${days}`];
  await stageAllocationNotices(
    tx,
    "subscription",
    "sub-1",
    undefined,
    undefined,
    week(1),
  );
  await stageAllocationNotices(
    tx,
    "subscription",
    "sub-1",
    undefined,
    undefined,
    week(8),
  );

  const keys = (notifyAppointmentBooked as Mock).mock.calls.map(
    ([, , opts]) => opts.dedupeKey,
  );
  expect(keys[0]).not.toEqual(keys[1]);
});

describe("a webinar or class allocation tells the team, read from the plan", () => {
  const user = (id: string) => ({ id, name: id });
  // The former collaborator still has a live staff row; the current one has none.
  const SEATS = [
    { role: "EXPERT", status: "CONFIRMED", user: user("host") },
    { role: "LEARNER", status: "CONFIRMED", user: user("learner") },
    { role: "COLLABORATOR", status: "CONFIRMED", user: user("left-the-team") },
  ];
  const TEAM = [
    {
      webinarPlanId: "plan-1",
      classPlanId: "plan-1",
      status: "ACCEPTED",
      expertProfile: { deletedAt: null, userId: "on-the-team" },
    },
    {
      webinarPlanId: "plan-1",
      classPlanId: "plan-1",
      status: "REMOVED",
      expertProfile: { deletedAt: null, userId: "left-the-team" },
    },
  ];
  const event = async (args: {
    select: { appointment: { select: { participants: { where: Where } } } };
  }) => {
    const plan = {
      id: "plan-1",
      title: "Open session",
      expertProfile: { user: user("host") },
    };
    return {
      webinarPlan: plan,
      classPlan: plan,
      appointment: {
        id: "appt-1",
        organizationId: null,
        participants: SEATS.filter((seat) =>
          matchesWhere(seat, args.select.appointment.select.participants.where),
        ),
        occurrences: [row(5, "SCHEDULED")],
      },
    };
  };
  const groupTx = {
    webinar: { findUnique: event },
    class: { findUnique: event },
    collaborator: {
      findMany: async ({ where }: { where: Where }) =>
        TEAM.filter((member) => matchesWhere(member, where)),
    },
  } as unknown as Tx;

  it.each(["webinar", "class"] as const)(
    "sends the %s notice to the host, the learners and the current team only",
    async (eventType) => {
      (notifyAppointmentBooked as Mock).mockClear();
      (notifyAppointmentPartiallyScheduled as Mock).mockClear();
      await stageAllocationNotices(groupTx, eventType, "event-1", {
        partial: true,
      });

      const [recipients, payload] = (notifyAppointmentBooked as Mock).mock
        .calls[0];
      expect([...recipients].sort()).toEqual([
        "host",
        "learner",
        "on-the-team",
      ]);
      expect(payload.consulteeName).toBe("learner");
      // What happens to the unplaced sessions is the learners' notice alone.
      expect(
        (notifyAppointmentPartiallyScheduled as Mock).mock.calls[0][0],
      ).toEqual(["learner"]);
    },
  );
});

describe("a booking paid before its time was set gets its confirmation at the first placement", () => {
  const firstPlacementTx = (opts: {
    organizationId: string | null;
    earlierRows: number;
    confirmedEmails: number;
  }) =>
    ({
      ...tx,
      mentorship: {
        findUnique: async (args: never) => ({
          ...(await (
            tx as unknown as {
              mentorship: { findUnique: (a: never) => Promise<object> };
            }
          ).mentorship.findUnique(args)),
          appointment: {
            id: "appt-1",
            organizationId: opts.organizationId,
            occurrences: [OCCURRENCES[3]],
          },
        }),
      },
      appointmentOccurrence: { count: async () => opts.earlierRows },
      emailOutbox: { count: async () => opts.confirmedEmails },
    }) as unknown as Tx;

  beforeEach(() => mockStageBooked.mockClear());

  it.each([
    ["an individual buyer", null],
    ["an organisation-funded member", "org-1"],
  ])(
    "stages %s's confirmation, to the buyer only",
    async (_who, organizationId) => {
      const notices = await stageAllocationNotices(
        firstPlacementTx({
          organizationId,
          earlierRows: 0,
          confirmedEmails: 0,
        }),
        "subscription",
        "sub-1",
        undefined,
        "approved",
        ["occ-1"],
      );
      expect(mockStageBooked).toHaveBeenCalledTimes(1);
      const [, args] = mockStageBooked.mock.calls[0];
      expect(args).toMatchObject({
        appointmentId: "appt-1",
        consulteeUserId: "consultee-1",
        consultantUserId: null,
        startsAt: OCCURRENCES[3].startsAt,
      });
      expect(args.dashboardUrl).toContain(organizationId ?? "client");
      expect(notices.emails).toEqual([
        { rows: [{ staged: null }], emailType: "APPOINTMENT_BOOKED" },
      ]);
    },
  );

  it.each([
    ["a top-up after earlier sessions", 3, 0, ["occ-9"]],
    ["a booking checkout already confirmed", 0, 1, ["occ-1"]],
    ["an approval that only confirms requested times", 0, 0, []],
  ])(
    "stages nothing for %s",
    async (_case, earlierRows, confirmedEmails, placed) => {
      await stageAllocationNotices(
        firstPlacementTx({
          organizationId: null,
          earlierRows,
          confirmedEmails,
        }),
        "subscription",
        "sub-1",
        undefined,
        "approved",
        placed,
      );
      expect(mockStageBooked).not.toHaveBeenCalled();
    },
  );
});

describe("a plan's first approval stages the learner's started bell and email", () => {
  const staged = (organizationId: string | null) =>
    ({
      ...tx,
      mentorship: {
        findUnique: async (args: never) => ({
          ...(await (
            tx as unknown as {
              mentorship: { findUnique: (a: never) => Promise<object> };
            }
          ).mentorship.findUnique(args)),
          appointment: { id: "appt-1", organizationId, occurrences: [] },
        }),
      },
    }) as unknown as Tx;

  beforeEach(() => {
    mockStageStarted.mockClear();
    (notifySubscriptionStarted as Mock).mockClear();
  });

  it.each([
    ["an individual learner", null, "/dashboard/go/client/appointments"],
    [
      "an organisation-funded member",
      "org-1",
      "/dashboard/organization/org-1/appointments",
    ],
  ])(
    "stages both for %s, keyed once per plan",
    async (_who, organizationId, link) => {
      history = [{ fromStatus: "PENDING", toStatus: "APPROVED" }];
      const notices = await stageAllocationNotices(
        staged(organizationId),
        "subscription",
        "sub-1",
        undefined,
        "approved",
      );

      const [learner, payload, key, opts] = (notifySubscriptionStarted as Mock)
        .mock.calls[0];
      expect([learner, key]).toEqual(["consultee-1", "sub:sub-1:started"]);
      expect(opts).toHaveProperty("tx");
      expect(payload.dashboardUrl).toContain(link);
      const [, emailArgs] = mockStageStarted.mock.calls[0];
      expect(emailArgs).toMatchObject({
        subscriptionId: "sub-1",
        userIds: ["consultee-1"],
        kind: "SUBSCRIPTION_STARTED",
        planTitle: "Weekly coaching",
        consultantName: "Host",
      });
      expect(emailArgs.dashboardUrl).toContain(link);
      expect(notices.bells).toContain("started-bell");
      expect(notices.emails).toContainEqual({
        rows: [{ staged: "email" }],
        emailType: "SUBSCRIPTION_STARTED",
      });
    },
  );

  it.each([
    ["no history row", []],
    ["a re-allocation's self-edge only", [["APPROVED", "APPROVED"]]],
    [
      "an approval after a whole-plan release",
      [
        ["PENDING", "APPROVED"],
        ["APPROVED", "PENDING"],
        ["PENDING", "APPROVED"],
      ],
    ],
    [
      "a second approval racing the first",
      [
        ["PENDING", "APPROVED"],
        ["PENDING", "APPROVED"],
      ],
    ],
  ])("stages neither after %s", async (_case, rows) => {
    history = (rows as string[][]).map(([fromStatus, toStatus]) => ({
      fromStatus,
      toStatus,
    }));
    const notices = await stageAllocationNotices(
      staged(null),
      "subscription",
      "sub-1",
      undefined,
      "approved",
    );
    expect(notifySubscriptionStarted).not.toHaveBeenCalled();
    expect(mockStageStarted).not.toHaveBeenCalled();
    expect(notices.emails ?? []).not.toContainEqual(
      expect.objectContaining({ emailType: "SUBSCRIPTION_STARTED" }),
    );
  });
});
