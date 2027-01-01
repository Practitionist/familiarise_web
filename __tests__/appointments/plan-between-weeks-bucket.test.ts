/**
 * A plan whose placed sessions are all over, but which still has sessions to place, is not past: each list, the
 * booking page and the learner's Home read it through their own mapper. Once the plan has ended, it is.
 */
import { describe, expect, it } from "vitest";
import {
  mentorshipRow,
  NEXT_WEEK_1,
  NEXT_WEEK_2,
  PLAN_END,
  THIS_WEEK_1,
  THIS_WEEK_2,
} from "../fixtures/mentorship-plan-row";

import { processAllEvents } from "@/app/dashboard/learner/[learnerId]/(features)/home/event-processor";
import { mapExpertAppointments } from "@/lib/appointments/map-expert";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TLearnerEventsResponse } from "@/types/learner-events";

type Row = ReturnType<typeof mentorshipRow>;
const onBookingPage = (row: Row, side: "expert" | "learner", now: Date) =>
  mapAppointmentDetail(
    { appointment: row } as unknown as TAppointmentDetail,
    side,
    now,
    "cp-1",
  ).vm;

/** Sunday 11 October: both sessions of week 1 are over, week 2 has none yet. */
const SUNDAY = new Date("2026-10-11T12:00:00Z");
const paid = {
  payments: [
    { id: "pay-1", userId: "u-learner", paymentStatus: "SUCCEEDED", legs: [] },
  ],
};

const onExpertList = (row: Row, now: Date) =>
  mapExpertAppointments(
    { expertId: "cp-1", appointments: [row] } as unknown as Parameters<
      typeof mapExpertAppointments
    >[0],
    now,
  )[0];
const learnerEvents = ({ mentorship, ...appointment }: Row) =>
  ({
    consultations: [],
    mentorships: [
      { ...mentorship, appointment: { ...appointment, parkedSessions: 0 } },
    ],
    webinars: [],
    classes: [],
    trials: [],
  }) as unknown as TLearnerEventsResponse;
const onLearnerList = (row: Row, now: Date) =>
  mapLearnerEvents(learnerEvents(row), now)[0];
const onLearnerHome = (row: Row, now: Date) =>
  processAllEvents(learnerEvents(row), now).flatMap(
    (e) => e.needsActionReason ?? [],
  );

const held = { status: "COMPLETED" };

describe("between two plan weeks", () => {
  const row = mentorshipRow(
    [
      { ...THIS_WEEK_1, ...held },
      { ...THIS_WEEK_2, ...held },
    ],
    paid,
  );

  it("the expert has times to set, and the learner waits for them", () => {
    expect(onExpertList(row, SUNDAY)).toMatchObject({
      bucket: "needsAction",
      needsActionReason: "AWAITING_SCHEDULING",
    });
    expect(onLearnerList(row, SUNDAY)).toMatchObject({
      bucket: "waiting",
      needsActionReason: "AWAITING_SCHEDULING",
    });
    expect(onLearnerHome(row, SUNDAY)).toEqual(["AWAITING_SCHEDULING"]);
    expect(onBookingPage(row, "expert", SUNDAY).bucket).toBe("needsAction");
    expect(onBookingPage(row, "learner", SUNDAY).bucket).toBe("waiting");
  });

  it("is upcoming again once a later session has a time", () => {
    const next = mentorshipRow(
      [{ ...THIS_WEEK_1, ...held }, NEXT_WEEK_1],
      paid,
    );
    expect(onExpertList(next, SUNDAY).bucket).toBe("upcoming");
    expect(onLearnerList(next, SUNDAY).bucket).toBe("upcoming");
  });
});

it("a plan with no session left to place is past once its last one is over", () => {
  const row = mentorshipRow(
    [THIS_WEEK_1, THIS_WEEK_2, NEXT_WEEK_1, NEXT_WEEK_2].map((s) => ({
      ...s,
      ...held,
    })),
    { ...paid, sessionsTotal: 4 },
  );
  const now = new Date("2026-10-20T00:00:00Z");
  expect(onExpertList(row, now).bucket).toBe("past");
  expect(onLearnerList(row, now).bucket).toBe("past");
});

it("a plan whose last week is full is past, even with earlier sessions never placed", () => {
  const row = mentorshipRow(
    ["2026-10-26T05:30:00Z", "2026-10-27T05:30:00Z"].map((at) => ({
      at,
      ...held,
    })),
    paid,
  );
  const now = new Date("2026-10-28T12:00:00Z");
  expect(onExpertList(row, now)).toMatchObject({
    bucket: "past",
    needsActionReason: null,
    sessionsToPlace: 0,
  });
  expect(onLearnerList(row, now).bucket).toBe("past");
  expect(onLearnerHome(row, now)).toEqual([]);
});

it.each([
  ["with sessions never placed", [{ ...THIS_WEEK_1, ...held }]],
  ["with no session ever placed", []],
])(
  "a plan past its end, %s, is past and asks for no times",
  (_what, sessions) => {
    const row = mentorshipRow(sessions, paid);
    const after = new Date(PLAN_END.getTime() + 3_600_000);
    expect(onExpertList(row, after)).toMatchObject({
      bucket: "past",
      needsActionReason: null,
    });
    expect(onLearnerList(row, after).bucket).toBe("past");
    expect(onBookingPage(row, "expert", after).bucket).toBe("past");
    expect(onLearnerHome(row, after)).toEqual([]);
  },
);
