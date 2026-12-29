// @vitest-environment node
/**
 * A session ruled not held takes back its share while no bank has it: a READY share, one frozen from READY and one
 * in a payout never sent return to PENDING without a date. A share already sent stays, without the date it no longer
 * stands on. Classes and mentorships alike.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { matchesWhere, memTable, type Row } from "../fixtures/mem-db";

vi.mock("../../lib/payments/payouts/clawback-recovery", () => ({
  __esModule: true,
  releaseClawbackRecovery: vi.fn(async () => undefined),
}));
vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemEvent: vi.fn(async () => undefined),
  recordSystemEventSafe: vi.fn(async () => undefined),
}));

import { redateTranchesAfterVoid } from "../../lib/booking/mentorship-cycle";
import { dateClassSeatPay } from "../../lib/payments/payouts/class-seat-pay";
import {
  isUnsentPayout,
  UNSENT_EXPERT_PAYOUT,
} from "../../lib/payments/payouts/unsent-payout";
import type { Tx } from "../../lib/prisma";

const DAY = 24 * 3_600_000;
const NOW = new Date("2027-02-20T10:00:00.000Z");
const HOLD = 7 * DAY;
/** Rs 800 a session. */
const SHARE = 80_000;

/** Session `n` ended this many days before now. */
const DAYS_AGO: Record<number, number> = { 1: 30, 2: 20, 3: 10, 4: 3 };
const endOf = (n: number) => new Date(NOW.getTime() - DAYS_AGO[n] * DAY);
const session = (
  n: number,
  completionStatus = "COMPLETED",
  over: Row = {},
): Row => ({
  id: `occ-${n}`,
  appointmentId: "apt-1",
  appointment: {
    mentorshipId: null,
    payments: [{ paymentStatus: "SUCCEEDED", deletedAt: null }],
  },
  ordinal: n,
  startsAt: new Date(endOf(n).getTime() - 3_600_000),
  endsAt: endOf(n),
  completionStatus,
  outcome: completionStatus === "UNVERIFIED" ? "INCONCLUSIVE" : null,
  voidedAt: completionStatus === "VOIDED" ? NOW : null,
  hostCancelledAt: null,
  seatsSettledAt: null,
  isTentative: false,
  deletedAt: null,
  ...over,
});

type Share = {
  ordinal: number | null;
  status: string;
  /** The session its date came from; none for an undated share. */
  from?: number;
  preHoldStatus?: string;
  payoutId?: string;
};

function world(args: {
  kind: "class" | "mentorship";
  status?: string;
  sessions: Row[];
  shares: Share[];
  org?: Omit<Share, "ordinal">;
  payouts?: Row[];
  sessionsSold?: number[];
}) {
  const payouts = args.payouts ?? [];
  const payment = { id: "pay-1", paymentStatus: "SUCCEEDED", deletedAt: null };
  const dated = (from?: number) =>
    from === undefined ? null : new Date(endOf(from).getTime() + HOLD);
  const expert = args.shares.map((s, i) => ({
    id: `e${s.ordinal ?? "w"}-${i}`,
    paymentId: "pay-1",
    payment,
    expertProfileId: "expert-1",
    cycleOrdinal: s.ordinal,
    status: s.status,
    preHoldStatus: s.preHoldStatus ?? null,
    payoutId: s.payoutId ?? null,
    payout: payouts.find((p) => p.id === s.payoutId) ?? null,
    expertSharePaise: SHARE,
    refundedSharePaise: 0,
    holdUntilAt: dated(s.from),
    createdAt: new Date("2020-01-01"),
    holds: [],
    reversals: [],
    releasedFromPayoutId: null,
  }));
  const org = args.org
    ? [
        {
          id: "o1",
          paymentId: "pay-1",
          status: args.org.status,
          preHoldStatus: args.org.preHoldStatus ?? null,
          orgPayoutId: args.org.payoutId ?? null,
          orgPayout: payouts.find((p) => p.id === args.org?.payoutId) ?? null,
          holdUntilAt: dated(args.org.from),
          refundedAmountPaise: 0,
          holds: [],
          releasedFromPayoutId: null,
        },
      ]
    : [];
  const expertEarnings = {
    ...memTable(expert),
    // A tenured expert: no extra days.
    aggregate: vi.fn(async () => ({
      _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
    })),
  };
  const appointment: Row = {
    id: "apt-1",
    class:
      args.kind === "class" ? { status: args.status ?? "SCHEDULED" } : null,
    mentorship:
      args.kind === "mentorship"
        ? {
            status: args.status ?? "APPROVED",
            sessionsTotal: 4,
            sessionsPerWeek: 1,
            sessionsRefunded: 0,
            schedulingPeriodStartsAt: new Date("2027-01-18T00:00:00.000Z"),
            schedulingTimezone: "UTC",
            planEndsAt: null,
            mentorshipPlan: {
              totalSessions: 4,
              sessionsPerWeek: 1,
              durationInMonths: 1,
            },
          }
        : null,
    occurrences: args.sessions,
    participants: [
      {
        id: "seat-1",
        status: "CONFIRMED",
        paymentId: "pay-1",
        sessionsSold: args.sessionsSold ?? [1, 2, 3, 4],
      },
    ],
    payments: [
      {
        id: "pay-1",
        earnings: expert
          .slice(0, 1)
          .map((e) => ({ cycleOrdinal: e.cycleOrdinal })),
        refunds: [],
      },
    ],
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    appointment: memTable([appointment]),
    appointmentOccurrence: memTable(args.sessions),
    expertEarnings,
    organizationEarnings: memTable(org),
    expertPayout: memTable(payouts),
    organizationPayout: memTable(payouts),
    payment: memTable([payment]),
    // No refund left pay with its payee.
    ledgerTransaction: memTable([]),
    systemEvent: memTable([
      { id: "told", correlationId: "class-pay-per-session:apt-1" },
    ]),
  };
  const run = () =>
    args.kind === "class"
      ? dateClassSeatPay(tx as unknown as Tx, {
          appointmentId: "apt-1",
          now: NOW,
        })
      : redateTranchesAfterVoid(tx as unknown as Tx, {
          appointmentId: "apt-1",
          now: NOW,
        });
  /** Each share as [status, days until its date], and what the bank batch would take. */
  const shown = (rows: Row[]) =>
    rows.map((r) => [
      r.status,
      r.holdUntilAt instanceof Date
        ? (r.holdUntilAt.getTime() - NOW.getTime()) / DAY
        : null,
    ]);
  return {
    tx,
    run,
    expert,
    org,
    payouts,
    experts: () => shown(expert),
    orgs: () => shown(org),
    batchTakes: () =>
      expert
        .filter((r) => matchesWhere(r, { status: "READY", payoutId: null }))
        .map((r) => r.cycleOrdinal),
  };
}

const KINDS = [["class"], ["mentorship"]] as const;
const released = (n: number): Share => ({
  ordinal: n - 1,
  status: "READY",
  from: n,
});
/** Sessions 1 to 3 were held and their shares released; session 4 is ahead. */
const threeReleased = (
  kind: "class" | "mentorship",
  third: Share = released(3),
  payouts: Row[] = [],
) =>
  world({
    kind,
    sessions: [
      session(1),
      session(2),
      session(3, "VOIDED"),
      session(4, "SCHEDULED", { endsAt: new Date(NOW.getTime() + 5 * DAY) }),
    ],
    shares: [
      released(1),
      released(2),
      third,
      { ordinal: 3, status: "PENDING" },
    ],
    payouts,
  });

beforeEach(() => vi.clearAllMocks());

describe.each(KINDS)("a %s session ruled not held", (kind) => {
  it("takes back its released share, so Friday's batch leaves it out", async () => {
    const w = threeReleased(kind);
    expect(w.batchTakes()).toEqual([0, 1, 2]);
    await w.run();
    expect(w.experts()).toEqual([
      ["READY", -23],
      ["READY", -13],
      ["PENDING", null],
      ["PENDING", null],
    ]);
    expect(w.batchTakes()).toEqual([0, 1]);
    expect(w.expert.every((r) => r.refundedSharePaise === 0)).toBe(true);
  });

  it("takes back a released share that a hold froze; the hold stays", async () => {
    const w = threeReleased(kind, {
      ...released(3),
      status: "HELD",
      preHoldStatus: "READY",
    });
    await w.run();
    expect(w.experts()[2]).toEqual(["HELD", null]);
    expect(w.expert[2].preHoldStatus).toBe("PENDING");
  });

  it("cancels a payout that waits for approval and takes back only its own share", async () => {
    const w = threeReleased(
      kind,
      { ...released(3), status: "BATCHED", payoutId: "po-1" },
      [
        {
          id: "po-1",
          status: "PENDING",
          retryCount: 0,
          providerPayoutId: null,
        },
      ],
    );
    await w.run();
    expect(w.payouts[0].status).toBe("CANCELLED");
    expect(w.experts()[2]).toEqual(["PENDING", null]);
    expect(w.expert[2].payoutId).toBeNull();
    expect(w.batchTakes()).toEqual([0, 1]);
  });

  it.each([
    ["PAID", "COMPLETED", 0, NOW],
    ["BATCHED", "PROCESSING", 0, NOW],
    // Claimed once before: it may have reached the bank.
    ["BATCHED", "APPROVED", 1, null],
  ])(
    "leaves a %s share of a %s payout (claimed %i times before) where it is, and it no longer stands",
    async (status, payoutStatus, retryCount, sendStartedAt) => {
      const sent = (n: number) => ({
        ...released(n),
        status,
        payoutId: "po-1",
      });
      const w = world({
        kind,
        sessions: [
          session(1),
          session(2),
          session(3, "VOIDED"),
          session(4, "SCHEDULED", {
            endsAt: new Date(NOW.getTime() + 5 * DAY),
          }),
        ],
        shares: [sent(1), sent(2), sent(3), { ordinal: 3, status: "PENDING" }],
        payouts: [
          {
            id: "po-1",
            status: payoutStatus,
            retryCount,
            sendStartedAt,
            needsReconciliationAt: null,
            providerPayoutId: null,
          },
        ],
      });
      await w.run();
      expect(w.payouts[0].status).toBe(payoutStatus);
      expect(w.experts().slice(0, 3)).toEqual([
        [status, -23],
        [status, -13],
        [status, null],
      ]);
      expect(w.expert[2].payoutId).toBe("po-1");
    },
  );

  it("dates the released share again when another held session now stands for it, and only if that date is ahead", async () => {
    // Session 1 is ruled not held: session 2 stands for the first share, session 4, three days old, for the third.
    const w = world({
      kind,
      sessions: [session(1, "VOIDED"), session(2), session(3), session(4)],
      shares: [
        released(1),
        released(2),
        released(3),
        { ordinal: 3, status: "PENDING", from: 4 },
      ],
    });
    await w.run();
    expect(w.experts().map(([status]) => status)).toEqual([
      "READY",
      "READY",
      "PENDING",
      "PENDING",
    ]);
    expect(w.experts()[2]).toEqual(["PENDING", 4]);
    expect(w.experts()[3]).toEqual(["PENDING", null]);
  });

  it("takes back the organisation's released share, which waits for the last session", async () => {
    const w = world({
      kind,
      status: kind === "class" ? "COMPLETED" : "APPROVED",
      sessions: [session(1), session(2), session(3), session(4, "VOIDED")],
      shares: [1, 2, 3, 4].map(released),
      org: { status: "READY", from: 4 },
    });
    await w.run();
    expect(w.orgs()).toEqual([["PENDING", null]]);
    expect(w.experts()[3]).toEqual(["PENDING", null]);
  });

  it("a session put back to waiting for a person takes its share back too", async () => {
    const w = world({
      kind,
      status: "COMPLETED",
      sessions: [session(1), session(2), session(3), session(4, "UNVERIFIED")],
      shares: [1, 2, 3, 4].map(released),
      org: { status: "READY", from: 4 },
    });
    await w.run();
    expect(w.batchTakes()).toEqual([0, 1, 2]);
    expect(w.orgs()[0][0]).toBe("PENDING");
  });

  it("a share paid out of turn counts: only as many unsent ones stay due as sessions stand beyond it", async () => {
    const w = threeReleased(
      kind,
      { ...released(3), status: "PAID", payoutId: "po-1" },
      [
        {
          id: "po-1",
          status: "COMPLETED",
          retryCount: 0,
          providerPayoutId: "p",
        },
      ],
    );
    await w.run();
    // Two sessions stand; one of their shares was sent as the third.
    expect(w.experts()).toEqual([
      ["READY", -23],
      ["PENDING", null],
      ["PAID", -3],
      ["PENDING", null],
    ]);
  });
});

describe("a class seat paid in one share for the whole class", () => {
  const whole = (sessionsSold: number[]) =>
    world({
      kind: "class",
      status: "COMPLETED",
      sessions: [session(1, "VOIDED"), session(2), session(3), session(4)],
      shares: [{ ordinal: null, status: "READY", from: 4 }],
      org: { status: "READY", from: 4 },
      sessionsSold,
    });

  it("goes back whole and keeps its date: the release waits for the missed session", async () => {
    const w = whole([1, 2, 3, 4]);
    await w.run();
    expect(w.experts()).toEqual([["PENDING", 4]]);
    expect(w.orgs()).toEqual([["PENDING", 4]]);
  });

  it("stays released when the seat was not sold that session", async () => {
    const w = whole([2, 3, 4]);
    await w.run();
    expect(w.experts()).toEqual([["READY", 4]]);
  });
});

describe("a date that two sessions three days apart could both give", () => {
  /** Session 1 ended three days before session 2, and is ruled not held: session 2 pays the first share. */
  const threeDaysApart = (newExpert: boolean) => {
    const w = world({
      kind: "class",
      sessions: [
        session(1, "VOIDED", {
          endsAt: new Date(endOf(3).getTime() + 5 * DAY),
        }),
        session(2, "COMPLETED", {
          endsAt: new Date(endOf(3).getTime() + 8 * DAY),
        }),
        session(3, "SCHEDULED", { endsAt: new Date(NOW.getTime() + 5 * DAY) }),
      ],
      shares: [{ ordinal: 0, status: "PENDING" }],
      sessionsSold: [1, 2, 3],
    });
    if (newExpert) {
      w.tx.expertEarnings.aggregate.mockImplementation(async () => ({
        _sum: { expertSharePaise: 0, refundedSharePaise: 0 },
      }));
    }
    // Seven days after session 1 and three more for a new expert; or seven days after session 2.
    w.expert[0].holdUntilAt = new Date(NOW.getTime() + 5 * DAY);
    return w;
  };

  it("is written again for a new expert, whose share now waits ten days after session 2", async () => {
    const w = threeDaysApart(true);
    await w.run();
    expect(w.experts()).toEqual([["PENDING", 8]]);
  });

  it("stays for an expert who is not new", async () => {
    const w = threeDaysApart(false);
    await w.run();
    expect(w.experts()).toEqual([["PENDING", 5]]);
  });

  it("a date with the new-expert days stays after the expert stops being new", async () => {
    const w = world({
      kind: "class",
      sessions: [session(3), session(4, "SCHEDULED")],
      shares: [{ ordinal: 0, status: "PENDING" }],
      sessionsSold: [3, 4],
    });
    w.expert[0].holdUntilAt = new Date(endOf(3).getTime() + HOLD + 3 * DAY);
    await w.run();
    expect(w.experts()).toEqual([["PENDING", 0]]);
  });

  it("the organisation's share carries no new-expert days, so it follows its own last session", async () => {
    const w = world({
      kind: "class",
      sessions: [
        session(1, "COMPLETED", { endsAt: endOf(4) }),
        session(2, "COMPLETED", {
          endsAt: new Date(endOf(4).getTime() - 3 * DAY),
        }),
      ],
      shares: [{ ordinal: 0, status: "PENDING", from: 4 }],
      org: { status: "PENDING", from: 4 },
      sessionsSold: [2],
    });
    await w.run();
    expect(w.orgs()).toEqual([["PENDING", 1]]);
  });
});

it("a made-up session gives the share its date again", async () => {
  const makeUpEnd = new Date(NOW.getTime() - DAY);
  const w = world({
    kind: "class",
    sessions: [
      session(1),
      session(2),
      session(3, "VOIDED", { seatsSettledAt: NOW }),
      session(3, "COMPLETED", { id: "make-up", endsAt: makeUpEnd }),
    ],
    shares: [released(1), released(2), { ordinal: 2, status: "PENDING" }],
    sessionsSold: [1, 2, 3],
  });
  await w.run();
  expect(w.experts()[2]).toEqual(["PENDING", 6]);
});

it.each([
  ["waits for approval", { status: "PENDING" }, true],
  ["is claimed and not sent", { status: "PROCESSING" }, true],
  ["is being sent", { status: "PROCESSING", sendStartedAt: NOW }, false],
  ["was claimed before", { status: "APPROVED", retryCount: 1 }, false],
  [
    "is parked for a person",
    { status: "PROCESSING", needsReconciliationAt: NOW },
    false,
  ],
  ["has a bank id", { status: "PROCESSING", providerPayoutId: "p" }, false],
] as const)(
  "a payout that %s: the query and its in-memory twin agree",
  (_state, over, unsent) => {
    const payout = {
      retryCount: 0,
      sendStartedAt: null,
      needsReconciliationAt: null,
      providerPayoutId: null,
      ...over,
    };
    expect(isUnsentPayout(payout)).toBe(unsent);
    expect(matchesWhere(payout, UNSENT_EXPERT_PAYOUT)).toBe(unsent);
  },
);
