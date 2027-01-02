/**
 * @vitest-environment node
 */

/**
 * A class read through the detail page's real query and rendered for its host
 * and for a learner: the host keeps "Schedule make-up" on a session they
 * cancelled once no session is upcoming, the series move is offered only while
 * sessions are ahead, and a cancelled class offers neither.
 */

import { describe, expect, it, vi } from "vitest";
import "../fixtures/detail-page-mocks";
import { detailCalls, detailWorld } from "../fixtures/detail-page-modules";
import {
  expert,
  later,
  learner,
  payment,
  plan,
  wrapper,
} from "../fixtures/stored-bookings";

type Row = Record<string, unknown>;
vi.mock("@/lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/detail-page-modules")>(
      "../fixtures/detail-page-modules",
    )
  ).detailPrismaModule(),
);
vi.mock("../../components/scheduling/SingleTimePicker", () => ({
  SingleTimePicker: () => null,
}));
// The callout's exit door, as the page hands it over.
const exitDoor = vi.hoisted(() => ({
  exit: undefined as NeedsYouCalloutProps["exitSeries"],
}));
vi.mock(
  "../../components/appointments/detail/NeedsYouCallout",
  async (original) => {
    const actual =
      await original<
        typeof import("../../components/appointments/detail/NeedsYouCallout")
      >();
    return {
      ...actual,
      NeedsYouCallout: (props: NeedsYouCalloutProps) => {
        exitDoor.exit = props.exitSeries;
        return <actual.NeedsYouCallout {...props} />;
      },
    };
  },
);
// The list keeps row actions in a closed menu and past rows folded; print each
// row's actions and the number the page gives it, so the page's own gating
// and numbering are what the test reads.
vi.mock("../../components/appointments/detail/SessionSchedule", () => ({
  SessionSchedule: (props: {
    occurrences: { occurrenceId: string }[];
    rowActions: (session: { occurrenceId: string }) => { label: string }[];
    storedNumbers?: ReadonlyMap<string, { number: number; makeUp: boolean }>;
  }) => (
    <ul>
      {props.occurrences.flatMap((session) => {
        const stored = props.storedNumbers?.get(session.occurrenceId);
        return [
          <li key={`${session.occurrenceId}-number`}>
            {`${session.occurrenceId} is ${stored ? `#${stored.number}` : "numbered by date"}${stored?.makeUp ? " make-up" : ""}`}
          </li>,
          ...props
            .rowActions(session)
            .map((action) => (
              <li key={`${session.occurrenceId}-${action.label}`}>
                {`${session.occurrenceId}: ${action.label}`}
              </li>
            )),
        ];
      })}
    </ul>
  ),
}));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import type { NeedsYouCalloutProps } from "@/components/appointments/detail/NeedsYouCallout";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

const DAY = vi.hoisted(() => 86_400_000);
const HOUR = vi.hoisted(() => 3_600_000);

const session = vi.hoisted(
  () => (id: string, ordinal: number, startsAt: Date, over: Row) => ({
    id,
    appointmentId: "appt-1",
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative: false,
    completionStatus: "SCHEDULED",
    outcome: null,
    outcomeConfirmedAt: null,
    hostCancelledAt: null,
    voidedAt: null,
    seatsSettledAt: null,
    deletedAt: null,
    meeting: null,
    ...over,
  }),
);

const delivered = session("occ-held", 1, later(-7 * DAY), {
  completionStatus: "COMPLETED",
});
/** Cancelled by the host yesterday, no make-up placed, no seat refunded for it. */
const owed = session("occ-owed", 2, later(2 * DAY), {
  completionStatus: "CANCELLED",
  hostCancelledAt: later(-DAY),
});
const ahead = session("occ-ahead", 3, later(9 * DAY), {});
const makeUp = await vi.hoisted(async () => {
  const { later } = await import("../fixtures/stored-bookings");
  return session("occ-make-up", 2, later(5 * DAY), {});
});

function stored(
  occurrences: Row[],
  status = "SCHEDULED",
  sold = true,
  seatOrder: Row = {},
  sessionsSold: number[] = [1, 2, 3],
): Row {
  return wrapper({
    appointmentType: "CLASS",
    classId: "cls-1",
    class: {
      id: "cls-1",
      status,
      schedulingTimezone: "Asia/Kolkata",
      createdAt: later(-30 * DAY),
      classPlan: {
        ...plan,
        title: "Design cohort",
        sessionsPerWeek: 1,
        totalSessions: 3,
        collaborators: [],
      },
    },
    occurrences,
    participants: sold
      ? [
          {
            id: "seat-1",
            userId: learner.userId,
            role: "LEARNER",
            status: "CONFIRMED",
            sessionsSold,
            updatedAt: later(-10 * DAY),
            user: learner.user,
          },
        ]
      : [],
    payments: [
      {
        ...payment("paid"),
        originalAmountPaise: 50_000,
        ...seatOrder,
        taxAmountPaise: 0,
        paymentGateway: "RAZORPAY",
        receiptUrl: null,
        capturedAt: later(-10 * DAY),
        consumerInvoice: null,
        disputes: [],
        legs: [],
        childPayments: [],
      },
    ],
    organization: null,
    statusHistory: [],
  });
}

async function page(
  row: Row,
  role: "expert" | "learner",
  expertId = expert.id,
  view: { operatorView?: boolean; readOnly?: boolean } = {},
) {
  detailWorld.stored = row;
  detailWorld.detail = await readAppointmentDetail("appt-1");
  detailWorld.viewerId = role === "expert" ? expert.userId : learner.userId;
  return renderToStaticMarkup(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <AppointmentDetailClient
        appointmentId="appt-1"
        role={role}
        adapter={{
          role,
          detailHref: () => null,
          primaryAction: () => ({ kind: "view", label: "View" }),
          overflowItems: () => [],
          renderDialogs: () => null,
          readOnly: view.readOnly,
        }}
        backHref="/back"
        resourceHrefs={{ documents: "/d", recordings: "/r" }}
        supportRequestsBase="/support/requests"
        operatorView={view.operatorView ?? false}
        expertId={role === "expert" ? expertId : undefined}
      />
    </DisplayZoneProvider>,
  ).replace(/<!-- -->/g, "");
}

const MAKE_UP = "occ-owed: Schedule make-up";
const SERIES_MOVE = "Move";
const LEARNER_REFUND = "Can&#x27;t make it — refund this session";

describe("a class with a session ahead, seen by its host", () => {
  it("offers the make-up, the session cancel and the series move", async () => {
    const html = await page(stored([delivered, owed, ahead]), "expert");
    expect(html).toContain(MAKE_UP);
    expect(html).toContain("occ-ahead: Cancel this session");
    expect(html).toContain(SERIES_MOVE);
  });
});

describe("a sold class whose plan was later cut to three sessions", () => {
  const ADD = "Add dates";
  const cut = (sold: number[]) =>
    stored([delivered, owed, ahead], "SCHEDULED", true, {}, sold);

  it("still lets its host date the five its learners bought, and no more than that", async () => {
    expect(await page(cut([1, 2, 3, 4, 5]), "expert")).toContain(ADD);
    expect(await page(cut([1, 2, 3]), "expert")).not.toContain(ADD);
    // Session 3 of the plan has no date, and nobody bought it.
    expect(
      await page(
        stored([delivered, owed], "SCHEDULED", true, {}, [1, 2]),
        "expert",
      ),
    ).not.toContain(ADD);
  });

  it.each([
    ["our staff look at the host's page", { operatorView: true }],
    ["the page is read-only", { readOnly: true }],
  ])("offers no dates when %s, whom the door refuses", async (_who, view) => {
    expect(
      await page(cut([1, 2, 3, 4, 5]), "expert", expert.id, view),
    ).not.toContain(ADD);
  });
});

describe("a class with no learner seat, seen by its host", () => {
  it("offers no session cancel, and keeps the make-up of a session already cancelled", async () => {
    const html = await page(
      stored([delivered, owed, ahead], "SCHEDULED", false),
      "expert",
    );
    expect(html).not.toContain("Cancel this session");
    expect(html).toContain(MAKE_UP);
  });
});

describe("a class whose live sessions are all over, with a make-up owed", () => {
  it("keeps the host's make-up and offers no series move", async () => {
    const html = await page(stored([delivered, owed]), "expert");
    // Filed under Past: the only live session is over.
    expect(html).toContain("Last session");
    expect(html).toContain(MAKE_UP);
    expect(html).not.toContain(SERIES_MOVE);
    expect(html).not.toContain("Cancel this session");
  });

  it("offers a co-host nothing", async () => {
    const html = await page(stored([delivered, owed]), "expert", "cp-cohost");
    expect(html).not.toContain(MAKE_UP);
    expect(html).not.toContain(SERIES_MOVE);
  });

  it("offers the learner no host action", async () => {
    const html = await page(stored([delivered, owed]), "learner");
    expect(html).not.toContain(MAKE_UP);
    expect(html).not.toContain(SERIES_MOVE);
  });
});

describe("a cancelled class", () => {
  it("offers its host neither the make-up nor the series move", async () => {
    const html = await page(
      stored([delivered, owed, ahead], "CANCELLED"),
      "expert",
    );
    expect(html).not.toContain(MAKE_UP);
    expect(html).not.toContain(SERIES_MOVE);
    expect(html).not.toContain("Cancel this session");
  });
});

describe("a learner whose cancelled session has a make-up ahead", () => {
  it("is offered the refund in place of the make-up", async () => {
    const html = await page(stored([delivered, owed, makeUp]), "learner");
    expect(html).toContain(LEARNER_REFUND);
  });
});

describe("a learner whose seat has nothing to refund for a session", () => {
  const seat = (order: Row) =>
    page(
      stored([delivered, owed, makeUp], "SCHEDULED", true, order),
      "learner",
    );

  it("a free seat of a zero-priced class is told of the make-up and offered no refund", async () => {
    const html = await seat({
      paymentIntent: "free_seat",
      amountPaise: 0,
      originalAmountPaise: 0,
    });
    expect(html).toContain("Make-up for the");
    expect(html).not.toContain(LEARNER_REFUND);
  });

  it("a seat paid in referral credit is still offered it", async () => {
    const html = await seat({
      paymentIntent: "free_credit",
      amountPaise: 0,
      originalAmountPaise: 50_000,
    });
    expect(html).toContain(LEARNER_REFUND);
  });
});

describe("a class's session numbers on the booking page", () => {
  it.each(["expert", "learner"] as const)(
    "gives the %s's schedule each session's stored number and marks the make-up",
    async (role) => {
      // By date the make-up is third and the last session fourth.
      const html = await page(stored([delivered, owed, makeUp, ahead]), role);
      expect(html).toContain("<li>occ-held is #1</li>");
      expect(html).toContain("<li>occ-owed is #2</li>");
      expect(html).toContain("<li>occ-make-up is #2 make-up</li>");
      expect(html).toContain("<li>occ-ahead is #3</li>");
    },
  );
});

it("a learner who leaves through the exit right gets the page from the server, never the refused read", async () => {
  await page(stored([delivered, owed, ahead]), "learner");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ removed: true })),
  );
  expect(await exitDoor.exit?.exit(undefined)).toBe("left");
  vi.unstubAllGlobals();

  expect(detailCalls.refresh).toHaveBeenCalledTimes(1);
  expect(detailCalls.invalidateQueries).not.toHaveBeenCalled();
});
