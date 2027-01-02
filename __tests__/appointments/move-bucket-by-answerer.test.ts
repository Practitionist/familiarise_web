/**
 * An open move is filed by who must answer it: under "needs you" for that
 * side, and where the confirmed booking already was for the side that asked.
 * A booking an earlier build put back to PENDING for its move waits instead.
 */

import { describe, expect, it } from "vitest";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { deriveBucket, listedAt } from "@/lib/appointments/bucket";
import type { OccurrenceVM } from "@/lib/appointments/view-model";
import type { TLearnerEventsResponse } from "@/types/learner-events";

const NOW = new Date();
const DAY = 86_400_000;
const EXPERT = "u-expert";
const LEARNER = "u-learner";

const proposal = (initiatorRole: Opener) => ({
  id: "rr-1",
  status: "PENDING_REVIEW",
  reason: null,
  expiresAt: new Date(NOW.getTime() + 2 * DAY),
  releasedOccurrenceIds: ["occ-1"],
  initiatorRole,
  initiatedById: { EXPERT, LEARNER, OPERATOR: "u-staff" }[initiatorRole],
  proposedTimes: [
    {
      startsAt: new Date(NOW.getTime() + 3 * DAY),
      endsAt: new Date(NOW.getTime() + 3 * DAY + 3_600_000),
    },
  ],
});
type Opener = "EXPERT" | "LEARNER" | "OPERATOR";
type Build = "this build" | "an older build";
const session = (build: Build) => ({
  id: "occ-1",
  appointmentId: "appt-1",
  startsAt: new Date(NOW.getTime() + DAY),
  endsAt: new Date(NOW.getTime() + DAY + 3_600_000),
  isTentative: build === "an older build",
  completionStatus: build === "an older build" ? "RESCHEDULED" : "SCHEDULED",
  deletedAt: null,
  meeting: null,
});
const plan = {
  title: "Strategy call",
  expertProfile: {
    id: "cp-1",
    user: { id: EXPERT, name: "Hannah", image: null },
  },
};
const consultation = (build: Build) => ({
  id: "c-1",
  status: build === "an older build" ? "PENDING" : "APPROVED",
  bookingSource: "REQUEST_SUBMITTED",
  pendingPaymentUrl: null,
  consultationPlan: plan,
  requestedBy: { user: { id: LEARNER, name: "Charlotte", image: null } },
});
const appointment = (initiatorRole: Opener, build: Build) => ({
  id: "appt-1",
  organizationId: null,
  occurrences: [session(build)],
  payments: [
    {
      id: "p-1",
      paymentStatus: "SUCCEEDED",
      amountPaise: 50_000,
      currency: "INR",
      refunds: [],
    },
  ],
  rescheduleRequests: [proposal(initiatorRole)],
});

const learnerRow = (
  by: Opener,
  viewerId?: string,
  build: Build = "this build",
) =>
  mapLearnerEvents(
    {
      consultations: [
        { ...consultation(build), appointment: appointment(by, build) },
      ],
    } as unknown as TLearnerEventsResponse,
    NOW,
    "Asia/Kolkata",
    viewerId,
  )[0];

const expertRow = (
  by: Opener,
  viewerUserId?: string,
  build: Build = "this build",
) =>
  mapExpertAppointments(
    {
      expertId: "cp-1",
      viewerUserId,
      appointments: [
        {
          ...appointment(by, build),
          appointmentType: "CONSULTATION",
          consultation: consultation(build),
        },
      ],
    } as unknown as Parameters<typeof mapExpertAppointments>[0],
    NOW,
  )[0];

const ANSWER = { bucket: "needsAction", needsActionReason: "ANSWER_MOVE" };

describe("an open move is filed by who answers it", () => {
  it.each([
    ["this build", "upcoming"],
    ["an older build", "waiting"],
  ] as const)(
    "opened by %s: %s for the side that asked, to answer for the other",
    (build, asked) => {
      expect(learnerRow("LEARNER", LEARNER, build)).toMatchObject({
        bucket: asked,
      });
      expect(expertRow("EXPERT", EXPERT, build)).toMatchObject({
        bucket: asked,
      });
      expect(learnerRow("EXPERT", LEARNER, build)).toMatchObject(ANSWER);
      expect(expertRow("LEARNER", EXPERT, build)).toMatchObject(ANSWER);
    },
  );

  it("the expert answers support's request, and the client waits", () => {
    expect(expertRow("OPERATOR", EXPERT)).toMatchObject(ANSWER);
    expect(learnerRow("OPERATOR", LEARNER)).toMatchObject({
      bucket: "upcoming",
    });
  });

  it("before the session loads, the list's own side decides", () => {
    expect(learnerRow("EXPERT")).toMatchObject(ANSWER);
    expect(expertRow("EXPERT")).toMatchObject({ bucket: "upcoming" });
  });
});

describe("a move of one session of a mentorship", () => {
  const occ = (i: number, completionStatus: string) =>
    ({
      occurrenceId: `occ-${i}`,
      appointmentId: `appt-${i}`,
      startsAt: new Date(NOW.getTime() + (i + 1) * DAY),
      endsAt: new Date(NOW.getTime() + (i + 1) * DAY + 3_600_000),
      isTentative: false,
      completionStatus,
      meetingEndedAt: null,
      meetingEndedReason: null,
      parked: false,
    }) satisfies OccurrenceVM;
  const occurrences = Array.from({ length: 24 }, (_, i) => occ(i, "SCHEDULED"));

  it.each([
    ["expert", true, "needsAction"],
    ["expert", false, "upcoming"],
    ["learner", true, "needsAction"],
    ["learner", false, "upcoming"],
  ] as const)(
    "for the %s with the answer theirs=%s: %s",
    (viewer, moveToAnswer, bucket) => {
      expect(
        deriveBucket(
          {
            status: "APPROVED",
            kind: "MENTORSHIP",
            occurrences,
            moving: true,
            moveToAnswer,
            paid: true,
            now: NOW,
          },
          viewer,
        ).bucket,
      ).toBe(bucket);
    },
  );
});

describe("a booking with an open move keeps its time on the row", () => {
  it.each(["this build", "an older build"] as const)(
    "opened by %s: lists that time, not 'Not scheduled'",
    (build) => {
      const row = expertRow("EXPERT", EXPERT, build);
      expect(listedAt(row)?.getTime()).toBe(session(build).startsAt.getTime());
    },
  );

  it("a row with a live session lists that session", () => {
    const at = new Date(NOW.getTime() + DAY);
    expect(listedAt({ nextAt: at, reschedule: null })?.getTime()).toBe(
      at.getTime(),
    );
    expect(listedAt({ nextAt: null, reschedule: null })).toBeNull();
  });
});
