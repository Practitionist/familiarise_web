/**
 * @vitest-environment node
 */

/**
 * #1775 PR-A — the Requests inbox read and its HTTP twin. One fixture (a
 * PENDING consultation, an APPROVED_PENDING_PAYMENT mentorship, a
 * next-cycle mentorship and an AWAITING_PAYMENT trial) served by a
 * where-aware prisma mock, so the same rows answer the read and the route.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: vi.fn(),
  isPrivileged: vi.fn(() => false),
  forbiddenResponse: vi.fn(
    (message: string) =>
      new Response(JSON.stringify({ error: message }), { status: 403 }),
  ),
}));
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).inboxPrismaModule(),
);

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import { countRequestsToAnswer } from "@/lib/data/needs-you";
import { APPOINTMENT_LIST_SELECT } from "@/lib/booking/list-selects";
import { GET as getInbox } from "@/app/api/bookings/inbox/route";
import {
  inboxBucketOf,
  nextInboxSearch,
} from "@/lib/dashboard/requests-inbox-state";
import { deriveBookingPresentation } from "@/lib/dashboard/money-state";

import {
  CP,
  NOW,
  hoursAhead,
  paidUnallocatedMentorship,
  serve,
  serveInboxFixture,
} from "../fixtures/requests-inbox";

type MockPrisma = Parameters<typeof serveInboxFixture>[0];

beforeEach(() => {
  vi.clearAllMocks();
  serveInboxFixture(prisma as unknown as MockPrisma);
});
const read = (args: Partial<Parameters<typeof readRequestsInbox>[0]> = {}) =>
  readRequestsInbox({
    expertProfileId: CP,
    type: "consultation",
    sort: "priority",
    page: 1,
    now: NOW,
    ...args,
  });

describe("readRequestsInbox (A-1)", () => {
  it("a paid, unplaced plan is due at capture + 48 h, not the request hold (#1775 C-5)", async () => {
    const one = serve([paidUnallocatedMentorship]);
    (prisma.mentorship.findMany as Mock).mockImplementation(one.findMany);
    (prisma.mentorship.count as Mock).mockImplementation(one.count);
    const { rows } = await read({ type: "mentorship" });
    const row = rows.find((r) => r.id === "s-paid");
    // The fixture payment was created 2 h before NOW and has no capturedAt.
    expect(row?.deadline).toEqual(hoursAhead(46));
    expect(
      deriveBookingPresentation(row!.presentation, "EXPERT", {
        viewerZone: "UTC",
        now: NOW,
      }).nextAction,
    ).toMatchObject({ kind: "ALLOCATE", label: "Set times" });
  });

  it("names every kind, derives each deadline and buckets the four rows", async () => {
    const consultations = await read({ type: "consultation" });
    const mentorships = await read({ type: "mentorship" });
    const trials = await read({ type: "trial" });
    const rows = [...consultations.rows, ...mentorships.rows, ...trials.rows];
    // Priority within a bucket: amount desc, then the nearer clock first.
    expect(rows.map((r) => [r.id, r.kind])).toEqual([
      ["c-pending", "consultation"],
      ["c-awaiting", "consultation"],
      ["s-next", "next-cycle"],
      ["t-awaiting", "trial"],
    ]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    // PENDING → the 48 h hold; awaiting payment → the pay link's clock;
    // next cycle → the window start; a paid trial → paymentDueAt.
    expect(new Date(byId["c-pending"].deadline!)).toEqual(hoursAhead(18));
    expect(new Date(byId["c-awaiting"].deadline!)).toEqual(hoursAhead(6));
    expect(new Date(byId["s-next"].deadline!)).toEqual(NOW);
    expect(new Date(byId["t-awaiting"].deadline!)).toEqual(hoursAhead(20));
    expect(rows.map((r) => r.bucket)).toEqual([
      "answer-today",
      "waiting-on-them",
      "waiting-on-them",
      "waiting-on-them",
    ]);
    // The mentorship's words: the next batch and the booked count, never "slots".
    expect(byId["s-next"].entitlement).toMatchObject({
      total: 24,
      held: 4,
      // One of this plan week's two is already delivered: one left to place.
      cycle: { nextBatch: 1 },
    });
    expect(byId["t-awaiting"].amountPaise).toBe(50000);
    expect(mentorships.meta).toMatchObject({
      total: 1,
      counts: { consultation: 2, mentorship: 1, trial: 1 },
    });
    // The presentation reads the row through money-state, not a status switch.
    const { bookingState, moneyState } = deriveBookingPresentation(
      byId["c-awaiting"].presentation,
      "EXPERT",
      { viewerZone: "UTC", now: NOW },
    );
    expect(bookingState.state).toBe("AWAITING_PAYMENT");
    expect(moneyState.state).toBe("DUE");
  });

  it("sort=deadline orders by the clock and chip=awaiting-payment narrows to one", async () => {
    const sorted = await read({ type: "consultation", sort: "deadline" });
    expect(sorted.rows.map((r) => r.id)).toEqual(["c-awaiting", "c-pending"]);
    const chipped = await read({
      type: "consultation",
      chip: "awaiting-payment",
    });
    expect(chipped.rows.map((r) => r.id)).toEqual(["c-awaiting"]);
    expect(chipped.meta.total).toBe(1);
    // Deadline pages in SQL by the request clock, oldest first, id tiebreaker.
    const call = (prisma.consultation.findMany as Mock).mock.calls.find(
      ([args]) => args.orderBy,
    )![0];
    expect(call.orderBy).toEqual([{ requestedAt: "asc" }, { id: "asc" }]);
    // A-7 — occurrence includes are bounded to live rows on the inbox AND the list routes.
    expect(call.select.appointment.select.occurrences.where).toEqual({
      deletedAt: null,
    });
    expect(APPOINTMENT_LIST_SELECT.select.occurrences.where).toEqual({
      deletedAt: null,
    });
  });

  it("the bucket rule: only a REQUESTED row is the expert's to answer", () => {
    expect(
      inboxBucketOf(
        { kind: "consultation", deadline: hoursAhead(30) },
        "REQUESTED",
        NOW,
      ),
    ).toBe("this-week");
    expect(
      inboxBucketOf({ kind: "trial", deadline: null }, "REQUESTED", NOW),
    ).toBe("answer-today");
    expect(
      inboxBucketOf(
        { kind: "mentorship", deadline: hoursAhead(6) },
        "AWAITING_PAYMENT",
        NOW,
      ),
    ).toBe("waiting-on-them");
  });
});

describe("inbox URL state (QA #1783 case 3)", () => {
  it("writes chip / sort / page exactly as it writes type", () => {
    expect(nextInboxSearch("type=subscription", { chip: "next-cycle" })).toBe(
      "type=subscription&chip=next-cycle",
    );
    expect(
      nextInboxSearch("type=subscription&chip=next-cycle&page=2", {
        sort: "money",
      }),
    ).toBe("type=subscription&chip=next-cycle&sort=money");
    expect(
      nextInboxSearch("type=subscription&chip=next-cycle", { page: 3 }),
    ).toBe("type=subscription&chip=next-cycle&page=3");
    // A type change clears the chip and page; a cleared chip is absent.
    expect(
      nextInboxSearch("type=subscription&chip=next-cycle&page=3", {
        type: "trial",
      }),
    ).toBe("type=trial");
    expect(
      nextInboxSearch("type=subscription&chip=declined", { chip: null }),
    ).toBe("type=subscription");
  });
});

describe("GET /api/bookings/inbox (A-2)", () => {
  const session = (expertProfileId: string) => ({
    session: {
      user: {
        id: "u-1",
        role: "EXPERT",
        expertProfileId,
      },
    },
  });
  const call = (query: string) =>
    getInbox(new NextRequest(`http://localhost/api/bookings/inbox?${query}`));

  it("names the account the page belongs to, so an account switch is refused", async () => {
    (requireApiAuth as Mock).mockResolvedValue(session(CP));
    await call(`expertProfileId=${CP}&type=trial`);
    expect(requireApiAuth).toHaveBeenLastCalledWith({ expectUser: true });
  });

  it("reads no deleted payment for any kind of row", async () => {
    (requireApiAuth as Mock).mockResolvedValue(session(CP));
    const m = prisma as unknown as Record<string, Record<string, Mock>>;
    for (const [type, model] of [
      ["consultation", "consultation"],
      ["mentorship", "mentorship"],
      ["trial", "trial"],
    ]) {
      m[model].findMany.mockClear();
      await call(`expertProfileId=${CP}&type=${type}`);
      // A mentorship also has a read of its session counts, which selects no payment.
      const paymentReads = m[model].findMany.mock.calls
        .map(([args]) => args.select.appointment?.select.payments)
        .filter(Boolean);
      expect(paymentReads.length).toBeGreaterThan(0);
      for (const read of paymentReads) {
        expect(read.where).toEqual({ deletedAt: null });
      }
    }
  });

  it("answers 400 for a sort it does not know", async () => {
    (requireApiAuth as Mock).mockResolvedValue(session(CP));
    const res = await call(`expertProfileId=${CP}&sort=xyz`);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_ERROR");
  });

  it("answers 403 for a foreign expertProfileId and no-store for its own", async () => {
    (requireApiAuth as Mock).mockResolvedValue(session("cp-other"));
    expect((await call(`expertProfileId=${CP}`)).status).toBe(403);
    (requireApiAuth as Mock).mockResolvedValue(session(CP));
    const res = await call(`expertProfileId=${CP}&type=trial`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).rows.map((r: { id: string }) => r.id)).toEqual([
      "t-awaiting",
    ]);
  });
});

describe("countRequestsToAnswer", () => {
  it("sums the REQUESTED arms only; a trial never waits on the expert", async () => {
    const m = prisma as unknown as Record<string, Record<string, Mock>>;
    m.consultation.count.mockResolvedValue(2);
    m.mentorship.count.mockResolvedValue(3);
    m.trial.count.mockResolvedValue(4);
    await expect(countRequestsToAnswer({ expertProfileId: CP })).resolves.toBe(
      5,
    );
    expect(m.trial.count).not.toHaveBeenCalled();
  });
});
