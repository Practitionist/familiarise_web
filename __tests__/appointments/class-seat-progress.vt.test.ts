/** A learner's class count is their own seat's: the sessions it was sold, never the batch's. */
import { expect, it } from "vitest";

import { mapConsulteeEvents } from "@/lib/appointments/map-consultee";
import { mapAppointmentDetail } from "@/lib/appointments/map-detail";
import { batchSeatsLabel } from "@/lib/booking/batch-cards";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import type { TConsulteeEventsResponse } from "@/types/consultee-events";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

const row = (
  ordinal: number,
  hoursFromNow: number,
  completionStatus = "SCHEDULED",
) => {
  const startsAt = new Date(NOW.getTime() + hoursFromNow * HOUR);
  return {
    id: `o${ordinal}-${hoursFromNow}`,
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: false,
    completionStatus,
    deletedAt: null,
    meeting: null,
  };
};

// Session 1 ran before they joined, 2 is cancelled and owed, 3 was settled, 4 is ahead.
const BEFORE_MAKE_UP = [
  row(1, -72, "COMPLETED"),
  row(2, -48, "CANCELLED"),
  row(3, -24, "CANCELLED"),
  row(4, 48),
];
const WITH_MAKE_UP = [...BEFORE_MAKE_UP, row(2, 24)];

const classPlan = {
  title: "Physics",
  totalSessions: 4,
  expertProfile: { id: "cp-1", user: { name: "Hannah", image: null } },
};

const groupOf = {
  "the booking page": (occurrences: object[], sessionsSold: number[]) =>
    mapAppointmentDetail(
      {
        rosterVisible: false,
        appointment: {
          id: "appt",
          appointmentType: "CLASS",
          organizationId: null,
          consultation: null,
          mentorship: null,
          webinar: null,
          trial: null,
          class: { status: "SCHEDULED", classPlan },
          payments: [],
          participants: [
            {
              userId: "me",
              role: "LEARNER",
              status: "CONFIRMED",
              sessionsSold,
              user: { name: "Me", image: null },
            },
          ],
          occurrences,
        },
      } as unknown as TAppointmentDetail,
      "consultee",
      NOW,
      undefined,
      "me",
    ).vm.group,
  "the bookings list": (occurrences: object[], sessionsSold: number[]) =>
    mapConsulteeEvents(
      {
        consultations: [],
        subscriptions: [],
        webinars: [],
        trials: [],
        classes: [
          {
            id: "class-1",
            status: "SCHEDULED",
            classPlan,
            appointment: {
              id: "appt",
              occurrences,
              payments: [],
              participants: [{ status: "CONFIRMED", sessionsSold }],
            },
          },
        ],
      } as unknown as TConsulteeEventsResponse,
      NOW,
    )[0]?.group,
};

it.each(Object.entries(groupOf))(
  "%s counts a late joiner's own sessions, and a make-up adds none",
  (_where, group) => {
    const mine = { total: 2, completed: 0 };
    expect(group(BEFORE_MAKE_UP, [2, 4])).toEqual(mine);
    expect(group(WITH_MAKE_UP, [2, 4])).toEqual(mine);
    expect(group(BEFORE_MAKE_UP, [4])).toEqual({ total: 1, completed: 0 });
    // A learner who joined on time has session 1 behind them.
    expect(group(WITH_MAKE_UP, [1, 2, 3, 4])).toEqual({
      total: 4,
      completed: 1,
    });
  },
);

it.each(Object.entries(groupOf))(
  "%s does not count a voided session as done while its make-up is owed",
  (_where, group) => {
    const voided = [row(2, -48, "VOIDED"), row(4, 48)];
    expect(group(voided, [2, 4])).toEqual({ total: 2, completed: 0 });
    // Its make-up, once held, is what completes the number.
    expect(group([...voided, row(2, -4, "COMPLETED")], [2, 4])).toEqual({
      total: 2,
      completed: 1,
    });
  },
);

it.each(Object.entries(groupOf))(
  "%s counts the class's sessions for a seat that stores no numbers",
  (_where, group) => {
    expect(group(BEFORE_MAKE_UP, [])).toEqual({ total: 2, completed: 1 });
  },
);

it("names the seats of the batches, not the plan's default", () => {
  expect(batchSeatsLabel([{ seats: 1 }], 30)).toBe("1 max");
  expect(batchSeatsLabel([{ seats: 30 }, { seats: 30 }], 30)).toBe("30 max");
  expect(batchSeatsLabel([{ seats: 30 }, { seats: 1 }], 30)).toBe(
    "1 to 30 by batch",
  );
  expect(batchSeatsLabel([], 30)).toBe("30 max");
});
