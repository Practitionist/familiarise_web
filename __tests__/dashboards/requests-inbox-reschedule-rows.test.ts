/**
 * A booking someone asked to move is never a request to decline:
 * the client's proposal is accepted (or placed) or turned down to keep the
 * original time, the expert's own proposal waits on the client and can
 * only be withdrawn, and the row's clock is the proposal's own expiry.
 */

// The inbox reaches payout setup, whose clawback notices load the email stack (unloadable in jsdom).
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/payments/payouts/clawback-notifications", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).clawbackNoticesModule(),
);

vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/requests-inbox-mocks")>(
      "../fixtures/requests-inbox-mocks",
    )
  ).inboxPrismaModule(),
);

import prisma from "@/lib/prisma";
import { readRequestsInbox } from "@/lib/data/requests-inbox";
import { deriveBookingPresentation } from "@/lib/dashboard/money-state";
import type { InboxRowInput } from "@/lib/dashboard/requests-inbox-state";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { rowActions } from "@/components/dashboard/shared/requests/InboxRow";
import {
  proposalLine,
  requestFacts,
} from "@/components/dashboard/shared/requests/request-facts";
import { proposalAnswerToast } from "@/components/dashboard/shared/requests/labels";
import {
  CP,
  NOW,
  hoursAhead,
  movingConsultation,
  paidUnallocatedMentorship,
  serve,
  serveInboxFixture,
} from "../fixtures/requests-inbox";

type MockPrisma = Parameters<typeof serveInboxFixture>[0];
const viewer = { zone: "Asia/Kolkata", own: true };

let releasedFirst = false;

async function rowFor(
  by: Parameters<typeof movingConsultation>[0],
  withTimes: boolean,
) {
  const m = prisma as unknown as MockPrisma;
  serveInboxFixture(m);
  const c = serve([movingConsultation(by, withTimes, releasedFirst)]);
  m.consultation.findMany.mockImplementation(c.findMany);
  m.consultation.count.mockImplementation(c.count);
  const { rows } = await readRequestsInbox({
    expertProfileId: CP,
    type: "consultation",
    sort: "priority",
    page: 1,
    now: NOW,
  });
  const row = rows.find((r) => r.id === "c-moving");
  if (!row) throw new Error("moving row missing");
  return row;
}

const actionsOf = (row: Awaited<ReturnType<typeof rowFor>>) =>
  rowActions(
    row,
    deriveBookingPresentation(row.presentation, "EXPERT", {
      viewerZone: "UTC",
      now: NOW,
    }),
  );

beforeEach(() => vi.clearAllMocks());

const factsOf = (row: InboxRowInput, zone: ViewerZone) =>
  requestFacts(
    row,
    deriveBookingPresentation(row.presentation, "EXPERT", {
      viewerZone: zone.zone,
      now: NOW,
    }),
    zone,
  ).facts;
const whenOf = (row: InboxRowInput, zone: ViewerZone) =>
  factsOf(row, zone)[0]?.value;

describe.each([
  ["this build, the session still booked", false],
  ["an older build, the session released", true],
])("Requests inbox rows for a move opened by %s", (_build, released) => {
  beforeEach(() => {
    releasedFirst = released;
  });

  it("the client's proposal with times: Accept, or keep the original — never Decline", async () => {
    const row = await rowFor("LEARNER", true);
    expect(actionsOf(row)).toEqual({
      primary: { kind: "accept-proposal" },
      secondary: [{ kind: "keep-original" }],
    });
    expect(row.bucket).toBe("answer-today");
    expect(new Date(row.deadline!).getTime()).toBe(hoursAhead(20).getTime());
    expect(proposalLine(row, viewer)).toMatch(
      /^Priya Nair asked to move · proposed /,
    );
  });

  it("the client's 'any time works': pick a new time, or keep the original", async () => {
    const row = await rowFor("LEARNER", false);
    expect(actionsOf(row)).toEqual({
      primary: { kind: "place-new-time" },
      secondary: [{ kind: "keep-original" }],
    });
    expect(proposalLine(row, viewer)).toBe(
      "Priya Nair asked to move · any time works — you pick",
    );
  });

  it("support's release: pick a new time, or keep the original", async () => {
    const row = await rowFor("OPERATOR", false);
    expect(actionsOf(row)).toEqual({
      primary: { kind: "place-new-time" },
      secondary: [{ kind: "keep-original" }],
    });
    expect(proposalLine(row, viewer)).toBe(
      "Familiarise support asked to move this for Priya Nair · any time works — you pick",
    );
  });

  it("the expert's own proposal waits on the client, with Withdraw only", async () => {
    const row = await rowFor("EXPERT", true);
    expect(actionsOf(row)).toEqual({
      primary: null,
      secondary: [{ kind: "withdraw-proposal" }],
    });
    expect(row.bucket).toBe("waiting-on-them");
    expect(proposalLine(row, viewer)).toMatch(
      /^You asked to move this to .* · waiting for Priya Nair$/,
    );
  });

  it("the expert's own 'any time works' offers no placement the server refuses", async () => {
    const row = await rowFor("EXPERT", false);
    expect(actionsOf(row)).toEqual({
      primary: null,
      secondary: [{ kind: "withdraw-proposal" }],
    });
  });

  it("headlines a move from its original time to the proposed one, in the viewer's zone", async () => {
    expect(whenOf(await rowFor("LEARNER", true), viewer)).toBe(
      "Move: Wed 23 Sep, 5:30 PM to Thu 24 Sep, 5:30 PM IST",
    );
    expect(whenOf(await rowFor("LEARNER", false), viewer)).toBe(
      "Move from Wed 23 Sep, 5:30 PM IST",
    );
    expect(
      whenOf(await rowFor("LEARNER", true), { zone: "UTC", own: false }),
    ).toBe("Move: Wed 23 Sep, 12:00 PM to Thu 24 Sep, 12:00 PM UTC");
  });

  it("a mentorship keeps its count line, and headlines an open move by its times", async () => {
    const m = prisma as unknown as MockPrisma;
    serveInboxFixture(m);
    const s = serve([paidUnallocatedMentorship]);
    m.mentorship.findMany.mockImplementation(s.findMany);
    m.mentorship.count.mockImplementation(s.count);
    const { rows } = await readRequestsInbox({
      expertProfileId: CP,
      type: "mentorship",
      sort: "priority",
      page: 1,
      now: NOW,
    });
    const sub = rows.find((r) => r.id === "s-paid");
    if (!sub?.entitlement) throw new Error("mentorship row missing");
    expect(factsOf(sub, viewer)).toEqual([
      { label: "Sessions", value: "24", hint: "in the whole plan" },
      {
        label: "To set now",
        value: "2 times",
        hint: expect.stringMatching(/^for week \d+ of \d+$/),
      },
    ]);
    const moving = await rowFor("LEARNER", true);
    expect(
      whenOf(
        { ...sub, slots: moving.slots, proposal: moving.proposal },
        viewer,
      ),
    ).toBe("Move: Wed 23 Sep, 5:30 PM to Thu 24 Sep, 5:30 PM IST");
  });

  it("no moving row ever offers Decline", async () => {
    for (const [by, times] of [
      ["LEARNER", true],
      ["LEARNER", false],
      ["EXPERT", true],
      ["EXPERT", false],
    ] as const) {
      const actions = actionsOf(await rowFor(by, times));
      const kinds = [actions.primary, ...actions.secondary].map((a) => a?.kind);
      expect(kinds).not.toContain("decline");
    }
  });
});

describe("a move past its deadline, before the sweep ends it", () => {
  it("offers nothing to answer and reads by the status the restore writes", async () => {
    const m = prisma as unknown as MockPrisma;
    serveInboxFixture(m);
    const moving = movingConsultation("LEARNER", true);
    const lapsed = {
      ...moving,
      appointment: {
        ...moving.appointment,
        rescheduleRequests: moving.appointment.rescheduleRequests.map((r) => ({
          ...r,
          expiresAt: new Date(NOW.getTime() - 60_000),
          originStatus: "APPROVED",
        })),
      },
    };
    const c = serve([lapsed]);
    m.consultation.findMany.mockImplementation(c.findMany);
    m.consultation.count.mockImplementation(c.count);
    const { rows } = await readRequestsInbox({
      expertProfileId: CP,
      type: "consultation",
      sort: "priority",
      page: 1,
      now: NOW,
    });
    const row = rows.find((r) => r.id === "c-moving");
    if (!row) return;
    const actions = actionsOf(row);
    const kinds = [actions.primary, ...actions.secondary].map((a) => a?.kind);
    expect(kinds).not.toContain("accept-proposal");
    expect(kinds).not.toContain("keep-original");
    expect(row.proposal).toBeNull();
    expect(
      deriveBookingPresentation(row.presentation, "EXPERT", {
        viewerZone: "UTC",
        now: NOW,
      }).bookingState.state,
    ).not.toBe("BEING_MOVED");
  });
});

describe("the inbox's tab counts", () => {
  it("leave out a move past its deadline, with the same counts issued", async () => {
    const m = prisma as unknown as MockPrisma;
    serveInboxFixture(m);
    await readRequestsInbox({
      expertProfileId: CP,
      type: "consultation",
      sort: "priority",
      page: 1,
      now: NOW,
    });
    const wheres = m.consultation.count.mock.calls.map(([a]) =>
      JSON.stringify(a.where),
    );
    // One count per tab source, as before the exclusion.
    expect(wheres).toHaveLength(4);
    expect(
      wheres.some((w) =>
        /"originStatus":\{"in":\["APPROVED","APPROVED_PENDING_PAYMENT"\]\}/.test(
          w,
        ),
      ),
    ).toBe(true);
  });
});

describe("answering a reschedule from the inbox", () => {
  it("never claims the original time was kept when it was taken meanwhile", () => {
    expect(proposalAnswerToast("keep-original", "DECLINED")).toBe(
      "Kept the original time",
    );
    expect(proposalAnswerToast("keep-original", "RELEASED")).toBe(
      "That time was taken meanwhile — pick a new one",
    );
    expect(proposalAnswerToast("withdraw-proposal", undefined)).toBe(
      "Request withdrawn",
    );
  });
});
