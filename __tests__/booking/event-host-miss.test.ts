/**
 * @vitest-environment node
 */

/**
 * A confirmed absence of the expert from a webinar or a trial: one strike per
 * session, none during an outage, and a trial ends cancelled so the learner can
 * book this expert again. A paid trial owes its full refund once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/booking/plan-session-notices", () => ({
  stagePlanSessionNotices: vi.fn(async (_tx: unknown, args: unknown) => args),
  flushPlanSessionNotices: vi.fn(),
  reportPlanSessionFailure: vi.fn(),
}));
const { stampOwedOrHeld, driveRefundOwed } = vi.hoisted(() => ({
  stampOwedOrHeld: vi.fn(async (): Promise<unknown> => null),
  driveRefundOwed: vi.fn(async (): Promise<unknown> => ({ kind: "settled" })),
}));
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  stampOwedOrHeld,
  driveRefundOwed,
}));

import {
  applyEventHostMissTx,
  EVENT_HOST_MISS_PREFIX,
  finishEventHostMiss,
} from "@/lib/booking/event-host-miss";
import {
  flushPlanSessionNotices,
  reportPlanSessionFailure,
  stagePlanSessionNotices,
} from "@/lib/booking/plan-session-notices";
import { proposedNoticeCopy } from "@/lib/booking/outcome-notice-copy";
import { blockingTrialWhere } from "@/lib/trials/eligibility";
import { matchesWhere, memTable, type Row } from "../fixtures/mem-db";

const NOW = new Date("2026-12-23T10:00:00.000Z");
const START = new Date("2026-12-20T10:00:00.000Z");
const END = new Date("2026-12-20T10:30:00.000Z");
const PAIR = { learnerProfileId: "lp-asha", expertProfileId: "xp-hannah" };

function world(
  booking: "webinar" | "trial" | "class",
  over: Row = {},
  payments: { id: string }[] = [],
) {
  const expertProfile = { userId: "hannah", user: { name: "Hannah" } };
  const trial: Row = {
    id: "trial-1",
    ...PAIR,
    status: "COMPLETED",
    expertProfile,
    learnerProfile: { userId: "asha" },
    mentorshipPlan: { title: "Spanish" },
    appointment: { id: "apt-1", deletedAt: null },
    ...over,
  };
  const webinar = {
    webinarPlan: {
      title: "Pitch clinic",
      expertProfileId: "xp-hannah",
      expertProfile,
    },
  };
  const occurrence: Row = {
    id: "occ-1",
    appointmentId: "apt-1",
    startsAt: START,
    endsAt: END,
    completionStatus: "VOIDED",
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: NOW,
    seatsSettledAt: null,
    appointment: {
      organizationId: "org-1",
      payments,
      webinar: booking === "webinar" ? webinar : null,
      trial: booking === "trial" ? trial : null,
    },
  };
  const tx = {
    appointmentOccurrence: memTable([occurrence]),
    trial: memTable([trial]),
    appointmentParticipant: memTable(
      ["mira", "ravi"].map((userId) => ({
        id: `seat-${userId}`,
        appointmentId: "apt-1",
        userId,
        role: "LEARNER",
        status: "CONFIRMED",
      })),
    ),
    systemEvent: memTable([], "event"),
    platformIncident: memTable([]),
    maintenanceWindow: memTable([]),
    bookingStatusHistory: memTable([], "history"),
  };
  const apply = () =>
    applyEventHostMissTx(tx as never, { occurrenceId: "occ-1", now: NOW });
  const strikes = () =>
    tx.systemEvent.rows.filter((row) => (row.context as Row)?.strike);
  return { tx, trial, occurrence, apply, strikes };
}
type Staged = {
  parties: { userId: string; side: string }[];
  copyFor: (
    side: string,
    when: (at: Date) => string,
  ) => { lines: string[]; actionLabel: string };
  hrefFor?: (side: string) => string | null;
};
const staged = () =>
  vi
    .mocked(stagePlanSessionNotices)
    .mock.calls.map(([, args]) => args as unknown as Staged);

beforeEach(() => vi.clearAllMocks());

describe.each(["webinar", "trial"] as const)("a missed %s", (booking) => {
  it("strikes the expert once, however often it is applied", async () => {
    const w = world(booking);
    await w.apply();
    await w.apply();
    expect(w.strikes()).toEqual([
      expect.objectContaining({
        correlationId: "expert-reliability:xp-hannah",
        context: expect.objectContaining({
          strike: "EXPERT_NO_SHOW",
          appointmentId: "apt-1",
          occurrenceIds: ["occ-1"],
        }),
      }),
    ]);
    expect(
      w.tx.systemEvent.rows.filter(
        (row) => row.correlationId === `${EVENT_HOST_MISS_PREFIX}occ-1`,
      ),
    ).toHaveLength(1);
    expect(staged()).toHaveLength(1);
    expect(staged()[0].copyFor("host", String).lines.join(" ")).toMatch(
      /reliability record/,
    );
  });

  it("changes nothing during a declared outage", async () => {
    const w = world(booking);
    w.tx.platformIncident.rows.push({ id: "i", startsAt: START, endsAt: END });
    await expect(w.apply()).resolves.toBeNull();
    expect(w.tx.systemEvent.rows).toEqual([]);
    expect(w.trial.status).toBe("COMPLETED");
  });

  it.each([
    ["not confirmed", { outcomeConfirmedAt: null }],
    ["the learner's absence", { outcome: "LEARNER_ABSENT" }],
    ["cut short", { outcome: "CUT_SHORT" }],
    ["held after all", { completionStatus: "COMPLETED" }],
  ])("changes nothing when it is %s", async (_label, edit) => {
    const w = world(booking);
    Object.assign(w.occurrence, edit);
    await expect(w.apply()).resolves.toBeNull();
    expect(w.tx.systemEvent.rows).toEqual([]);
    expect(w.trial.status).toBe("COMPLETED");
  });
});

describe("a missed trial", () => {
  it.each(["SCHEDULED", "COMPLETED"])(
    "that is free and %s ends cancelled, which frees the pair, and points the learner to the same expert and to others",
    async (status) => {
      const w = world("trial", { status });
      expect(matchesWhere(w.trial, blockingTrialWhere(PAIR) as never)).toBe(
        true,
      );
      await w.apply();
      expect(w.trial.status).toBe("CANCELLED");
      expect(matchesWhere(w.trial, blockingTrialWhere(PAIR) as never)).toBe(
        false,
      );
      expect(w.tx.bookingStatusHistory.rows).toEqual([
        expect.objectContaining({ entityId: "trial-1", toStatus: "CANCELLED" }),
      ]);
      const [notice] = staged();
      expect(notice.parties.map((p) => p.userId).sort()).toEqual([
        "asha",
        "hannah",
      ]);
      const learner = notice.copyFor("learner", String);
      expect(learner.lines.join(" ")).toMatch(/another .*trial with Hannah/);
      expect(learner.lines.join(" ")).toContain("/explore/experts");
      expect(notice.hrefFor?.("learner")).toBe("/explore/experts/xp-hannah");
      expect(notice.hrefFor?.("host")).toBeNull();
    },
  );

  const paidTrial = (over: Row = {}) => world("trial", over, [{ id: "pay-1" }]);
  const OWED = {
    paymentId: "pay-1",
    amountPaise: null,
    key: "expert-absent:occ-1:pay:pay-1",
  };

  it("that was paid ends cancelled, owes the whole payment once, leaves the ops list and tells both", async () => {
    const w = paidTrial();
    const applied = await w.apply();
    await expect(w.apply()).resolves.toBeNull();
    expect(stampOwedOrHeld).toHaveBeenCalledExactlyOnceWith(
      w.tx,
      expect.objectContaining(OWED),
    );
    expect(w.trial.status).toBe("CANCELLED");
    expect(w.occurrence.seatsSettledAt).toEqual(NOW);
    expect(w.strikes()).toHaveLength(1);
    const [notice] = staged();
    expect(notice.parties.map((p) => p.userId).sort()).toEqual([
      "asha",
      "hannah",
    ]);
    for (const side of ["learner", "host"]) {
      expect(notice.copyFor(side, String).lines.join(" ")).toMatch(
        /paid .*refunded in full/,
      );
    }

    // Driven after the commit; a failure stays on the marker and is reported.
    driveRefundOwed.mockResolvedValueOnce({ kind: "failed", error: "down" });
    await finishEventHostMiss(applied);
    expect(driveRefundOwed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(OWED),
    );
    expect(reportPlanSessionFailure).toHaveBeenCalledTimes(1);
    expect(flushPlanSessionNotices).toHaveBeenCalledTimes(1);
  });

  it("that was paid stays on the ops list while another refund is owed on the payment", async () => {
    stampOwedOrHeld.mockResolvedValueOnce({ heldKey: "case-recommendation:1" });
    const w = paidTrial();
    await finishEventHostMiss(await w.apply());
    expect(w.occurrence.seatsSettledAt).toBeNull();
    expect(driveRefundOwed).not.toHaveBeenCalled();
  });

  it("that was paid and led to a plan is refunded, and stays converted", async () => {
    const w = paidTrial({ status: "CONVERTED" });
    await w.apply();
    expect(w.trial.status).toBe("CONVERTED");
    expect(stampOwedOrHeld).toHaveBeenCalledTimes(1);
    const learner = staged()[0].copyFor("learner", String).lines.join(" ");
    expect(learner).toMatch(/refunded in full/);
    expect(learner).not.toMatch(/cancelled|book another/);
  });

  it("whose learner already subscribed stays converted", async () => {
    const w = world("trial", { status: "CONVERTED" });
    await w.apply();
    expect(w.trial.status).toBe("CONVERTED");
    expect(staged()[0].parties.map((p) => p.userId)).toEqual(["hannah"]);
  });
});

describe("a missed webinar", () => {
  const texts = () => {
    const [notice] = staged();
    const words = (side: string) =>
      notice.copyFor(side, (at) => at.toISOString()).lines.join(" ");
    return { notice, learner: words("learner"), host: words("host") };
  };

  it("tells every buyer they may leave with a full refund or wait, and the host the 3 days they have", async () => {
    const w = world("webinar");
    await w.apply();
    const { notice, learner, host } = texts();
    expect(notice.parties.map((p) => p.userId)).toEqual([
      "mira",
      "ravi",
      "hannah",
    ]);
    expect(notice.hrefFor?.("learner")).toBeNull();
    const offerBy = "2026-12-26T10:00:00.000Z";
    expect(learner).toMatch(/leave now.*refunded in full/);
    expect(learner).toContain(offerBy);
    expect(host).toContain(`by ${offerBy}`);
    expect(host).toContain("2027-01-06T10:00:00.000Z");
  });

  it("promises no other date when the new date was missed too", async () => {
    const w = world("webinar");
    w.tx.appointmentOccurrence.rows.push({
      id: "occ-0",
      appointmentId: "apt-1",
      completionStatus: "CANCELLED",
      outcome: "HOST_ABSENT",
      outcomeConfirmedAt: START,
      deletedAt: null,
      appointment: { webinarId: "w-1" },
    });
    await w.apply();
    const { learner, host } = texts();
    expect(learner).toMatch(/already the new date.*refunded in full/);
    expect(host).toMatch(/every seat is refunded in full/);
    expect(`${learner} ${host}`).not.toMatch(/until|Set a new date/);
  });
});

it("leaves a class to its own rules", async () => {
  const w = world("class");
  await expect(w.apply()).resolves.toBeNull();
  expect(w.tx.systemEvent.rows).toEqual([]);
});

describe("the notice before the absence is confirmed", () => {
  const copy = (booking: "webinar" | "trial", side: "learner" | "host") =>
    proposedNoticeCopy({
      outcome: "HOST_ABSENT",
      booking,
      side,
      planTitle: "Spanish",
      sessionWhen: "Sun 20 Dec",
      windowClosesWhen: "Tue 22 Dec",
      hasRecording: false,
    } as never).lines.join(" ");

  it("tells the expert that the miss goes on their record", () => {
    for (const booking of ["webinar", "trial"] as const) {
      expect(copy(booking, "host")).toMatch(
        /added to your reliability record, which only you and our team see/,
      );
    }
  });

  it("tells a trial's learner that what they paid is refunded and another can be booked", () => {
    expect(copy("trial", "learner")).toMatch(
      /refunded in full.*book a trial again/,
    );
  });
});
