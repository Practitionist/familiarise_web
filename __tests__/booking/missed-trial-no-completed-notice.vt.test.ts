/**
 * @vitest-environment node
 */

/**
 * A trial the expert missed is not told as completed: the sweep waits while the
 * absence is unconfirmed, and no door sends "Continue with …" for a missed call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu/service", () => ({
  notifyTrialCompleted: vi.fn(async () => [{ staged: { id: "bell" } }]),
}));
vi.mock("@/lib/email/senders/booking", () => ({
  prepareTrialLifecycleEmail: vi.fn(async () => null),
  stageTrialLifecycleEmailOrAbort: vi.fn(async () => [{ id: "email" }]),
}));

import { stageTrialCompletedNotices } from "@/lib/booking/trial-completed-notice";
import { stageTrialLifecycleEmailOrAbort } from "@/lib/email/senders/booking";
import { notifyTrialCompleted } from "@/lib/novu/service";
import { completableTrialWhere } from "@/scripts/appointments/auto-complete-appointments";
import { matchesWhere, memTable, type Row } from "../fixtures/mem-db.vt";

const ENDED = new Date("2026-12-20T10:30:00.000Z");
const BUFFER = new Date("2026-12-20T12:00:00.000Z");

const sessionOf = (over: Row = {}): Row => ({
  isTentative: false,
  deletedAt: null,
  endsAt: ENDED,
  completionStatus: "COMPLETED",
  outcome: "HELD",
  outcomeConfirmedAt: null,
  ...over,
});
const absent = { completionStatus: "VOIDED", outcome: "HOST_ABSENT" };
const CONFIRMED = { ...absent, outcomeConfirmedAt: BUFFER };

describe("the sweep's free trials", () => {
  const completes = (session: Row) =>
    matchesWhere(
      {
        status: "SCHEDULED",
        paymentId: null,
        appointment: { occurrences: [session], payments: [] },
      },
      completableTrialWhere(BUFFER) as never,
    );

  it("wait while the expert's absence is unconfirmed", () => {
    expect(completes(sessionOf(absent))).toBe(false);
  });

  it.each([
    ["was held", {}],
    ["was ruled held after all", { outcome: "HELD" }],
    ["was missed by the learner", { outcome: "LEARNER_ABSENT" }],
    // An outage keeps a confirmed absence from cancelling the trial, so it still has to end.
    ["has a confirmed absence", CONFIRMED],
  ])("complete when the session %s", (_label, over) => {
    expect(completes(sessionOf(over))).toBe(true);
  });
});

describe("the completed notice", () => {
  const stage = (session: Row) =>
    stageTrialCompletedNotices(
      {
        appointmentOccurrence: memTable([
          {
            id: "occ",
            appointment: { trial: { id: "trial-1" } },
            ...sessionOf(session),
          },
        ]),
      } as never,
      {
        trialId: "trial-1",
        consultantUserId: "hannah",
        consulteeUserId: "asha",
        consultantName: "Hannah",
        consulteeName: "Asha",
        planTitle: "Spanish",
        mentorshipPlanId: "plan",
        dashboardUrl: "/x",
      },
      null,
    );
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["unconfirmed", absent],
    ["confirmed", CONFIRMED],
  ])(
    "is not sent for an %s expert absence, whoever completes the trial",
    async (_label, session) => {
      await expect(stage(session)).resolves.toEqual({ bells: [], emails: [] });
      expect(notifyTrialCompleted).not.toHaveBeenCalled();
      expect(stageTrialLifecycleEmailOrAbort).not.toHaveBeenCalled();
    },
  );

  it("is sent for a trial that was held", async () => {
    await stage({});
    expect(notifyTrialCompleted).toHaveBeenCalledTimes(2);
    expect(stageTrialLifecycleEmailOrAbort).toHaveBeenCalledTimes(1);
  });
});
