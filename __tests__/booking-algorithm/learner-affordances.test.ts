import { describe, expect, it } from "vitest";
import {
  learnerDestructiveAction,
  learnerMayReschedule,
  openProposalTarget,
  rescheduleStatusOk,
  type OpenRescheduleProposal,
} from "@/lib/appointments/learner-affordances";

describe("#1005 learner affordances", () => {
  it("allows reschedule only for 1:1 kinds, a trial included", () => {
    expect(learnerMayReschedule("CONSULTATION")).toBe(true);
    expect(learnerMayReschedule("MENTORSHIP")).toBe(true);
    expect(learnerMayReschedule("TRIAL")).toBe(true);
    expect(learnerMayReschedule("WEBINAR")).toBe(false);
    expect(learnerMayReschedule("CLASS")).toBe(false);
  });

  it("moves a confirmed trial or an approved request, nothing else", () => {
    expect(rescheduleStatusOk("TRIAL", "SCHEDULED")).toBe(true);
    expect(rescheduleStatusOk("TRIAL", "AWAITING_PAYMENT")).toBe(false);
    expect(rescheduleStatusOk("CONSULTATION", "APPROVED")).toBe(true);
    expect(rescheduleStatusOk("CONSULTATION", "PENDING")).toBe(false);
  });

  it("maps destructive actions by kind", () => {
    expect(learnerDestructiveAction("CONSULTATION")).toBe("cancel-booking");
    expect(learnerDestructiveAction("MENTORSHIP")).toBe("cancel-booking");
    expect(learnerDestructiveAction("TRIAL")).toBe("cancel-trial");
    expect(learnerDestructiveAction("WEBINAR")).toBe("leave-event");
    expect(learnerDestructiveAction("CLASS")).toBe("leave-event");
  });
});

describe("#1163 open proposal detection", () => {
  const proposal = (round: number): OpenRescheduleProposal => ({
    id: `req-${round}`,
    status: "PENDING_REVIEW",
    reason: null,
    expiresAt: "2099-08-20T10:00:00.000Z",
    initiatorRole: "EXPERT",
    initiatedById: "user-1",
    proposedTimes: [
      {
        startsAt: "2026-08-21T10:00:00.000Z",
        endsAt: "2026-08-21T10:30:00.000Z",
      },
      {
        startsAt: "2026-08-22T10:00:00.000Z",
        endsAt: "2026-08-22T10:30:00.000Z",
      },
    ],
  });

  it("finds the proposal on whichever appointment carries it — not the anchor", () => {
    const target = openProposalTarget([
      { id: "anchor", rescheduleRequests: [] },
      undefined,
      { id: "sibling", rescheduleRequests: [proposal(1)] },
    ]);
    expect(target?.appointmentId).toBe("sibling");
    expect(target?.proposal.id).toBe("req-1");
  });

  it("returns null when nothing is open (the reads pre-narrow to open statuses)", () => {
    expect(openProposalTarget([{ id: "a" }, null, undefined])).toBeNull();
  });
});
