/**
 * @jest-environment node
 */

/**
 * The availability grid route's host-only cell facts: a booked session the
 * published hours do not cover, and time held for a booking that is not
 * confirmed yet, are flagged for the viewers who already receive booking
 * details (the owning expert and staff). For every other viewer the body is
 * what it was without the flags.
 */

import "../fixtures/availability-grid-edges";
import { readFileSync } from "node:fs";
import path from "node:path";

import { NextRequest } from "next/server";
import { GET } from "../../app/api/scheduling/availability-with-allocation/[consultantId]/route";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";

const CONSULTANT_ID = "0193a8b2-5c4e-7abc-8def-00000000c0de";
const URL_BASE = `https://x.test/api/scheduling/availability-with-allocation/${CONSULTANT_ID}`;
const NOW = new Date("2026-09-07T09:50:00.000Z");
const DAY_QUERY =
  "startDateInUtc=2026-09-07T00:00:00.000Z&endDateInUtc=2026-09-08T00:00:00.000Z&timezone=UTC";
const DETAIL_QUERY = `${DAY_QUERY}&includeAppointmentDetails=true`;
const params = Promise.resolve({ consultantId: CONSULTANT_ID });

const mockedMarker = prisma.$queryRaw as unknown as jest.Mock;
const mockedProfile = prisma.expertProfile.findUnique as jest.Mock;
const mockedAppointments = prisma.appointment.findMany as jest.Mock;
const mockedMembership = prisma.orgMembership.findFirst as jest.Mock;
const mockedSession = getSession as jest.Mock;

type Cell = Record<string, unknown> & {
  startsAt: string;
  bookingStatus: string;
};
type Body = { data: Record<string, Cell[]>; leadMs: number };

const OWNER = {
  user: { id: "user-consultant", expertProfileId: CONSULTANT_ID },
};
const STAFF = { user: { id: "user-staff", role: "STAFF" } };
const LEARNER = { user: { id: "user-learner", role: "USER" } };
const ORG_ADMIN = { user: { id: "user-org-admin", role: "USER" } };

/** A confirmed 1:1 session of the host's own. */
function hostSession(id: string, startsAt: string, endsAt: string) {
  return {
    id,
    appointmentType: "CONSULTATION",
    consultation: {
      status: "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      consultationPlan: { title: "Spanish B1" },
      requestedBy: { user: { name: "Charlotte Reid" } },
    },
    mentorship: null,
    payments: [],
    occurrences: [
      {
        id: `occ-${id}`,
        startsAt: new Date(startsAt),
        endsAt: new Date(endsAt),
        isTentative: false,
        completionStatus: "SCHEDULED",
      },
    ],
  };
}

async function read(query: string): Promise<{ body: Body; cells: Cell[] }> {
  const res = await GET(new NextRequest(`${URL_BASE}?${query}`), { params });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Body;
  return { body, cells: Object.values(body.data).flat() };
}

const at = (cells: Cell[], time: string) =>
  cells.find((cell) => cell.startsAt.endsWith(`T${time}:00.000Z`));

beforeEach(() => {
  jest.clearAllMocks();
  // Only Date is faked: the request/response plumbing keeps real timers.
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
  mockedMarker.mockResolvedValue([
    {
      profileUpdatedAt: new Date("2026-09-01T10:00:00.000Z"),
      consultantDeletedAt: null,
      availabilityUpdatedAt: new Date("2026-09-01T11:00:00.000Z"),
      availabilityRowCount: 1,
      paymentsUpdatedAt: null,
      slotsUpdatedAt: null,
      slotRowCount: 0,
      collaboratorsUpdatedAt: null,
      requestsUpdatedAt: null,
      nextHoldExpiry: null,
    },
  ]);
  // Published 08:00–12:00 on the day asked for.
  mockedProfile.mockResolvedValue({
    id: CONSULTANT_ID,
    userId: "user-consultant",
    deletedAt: null,
    scheduleType: "CUSTOM",
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: [
      {
        id: "custom-1",
        startsAt: new Date("2026-09-07T08:00:00.000Z"),
        endsAt: new Date("2026-09-07T12:00:00.000Z"),
      },
    ],
  });
  // One session inside the published hours, one outside, one across their end.
  mockedAppointments.mockResolvedValue([
    hostSession(
      "inside",
      "2026-09-07T10:30:00.000Z",
      "2026-09-07T11:00:00.000Z",
    ),
    hostSession(
      "outside",
      "2026-09-07T13:00:00.000Z",
      "2026-09-07T14:00:00.000Z",
    ),
    hostSession(
      "across",
      "2026-09-07T11:30:00.000Z",
      "2026-09-07T12:30:00.000Z",
    ),
  ]);
  mockedSession.mockResolvedValue(null);
  mockedMembership.mockResolvedValue(null);
});

afterEach(() => {
  jest.useRealTimers();
});

describe("a booked session outside the published hours", () => {
  it.each([
    ["the owning expert", OWNER],
    ["staff", STAFF],
  ])("is flagged for %s", async (_who, session) => {
    mockedSession.mockResolvedValue(session);
    const { cells } = await read(DETAIL_QUERY);

    for (const time of ["13:00", "13:30"]) {
      expect(at(cells, time)).toMatchObject({
        bookingStatus: "fully-booked",
        outsidePublishedHours: true,
        overlappingAppointments: [
          {
            id: "outside",
            type: "CONSULTATION",
            title: "Spanish B1",
            with: "Charlotte Reid",
          },
        ],
      });
    }
  });

  it("is not flagged where a published window covers it", async () => {
    mockedSession.mockResolvedValue(OWNER);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "10:30")).toMatchObject({ bookingStatus: "fully-booked" });
    expect(at(cells, "10:30")).not.toHaveProperty("outsidePublishedHours");
  });

  it("is flagged only on the half-hours the windows leave uncovered", async () => {
    mockedSession.mockResolvedValue(OWNER);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "11:30")).not.toHaveProperty("outsidePublishedHours");
    expect(at(cells, "12:00")).toMatchObject({ outsidePublishedHours: true });
  });

  it("never flags an open cell", async () => {
    mockedSession.mockResolvedValue(OWNER);
    const { cells } = await read(DETAIL_QUERY);

    for (const cell of cells.filter((c) => c.bookingStatus === "available")) {
      expect(cell).not.toHaveProperty("outsidePublishedHours");
    }
  });

  it("does not flag busy time that is not the host's own session", async () => {
    // The host has nothing at 13:00; the learner being booked for is busy then.
    mockedSession.mockResolvedValue(OWNER);
    mockedAppointments.mockImplementation(
      async ({ include }: { include: Record<string, unknown> }) =>
        "trial" in include
          ? []
          : [
              hostSession(
                "learners-own",
                "2026-09-07T13:00:00.000Z",
                "2026-09-07T13:30:00.000Z",
              ),
            ],
    );
    const { cells } = await read(
      `${DETAIL_QUERY}&consulteeUserId=user-learner`,
    );

    expect(at(cells, "13:00")).toMatchObject({
      bookingStatus: "fully-booked",
      overlappingAppointments: [],
    });
    expect(at(cells, "13:00")).not.toHaveProperty("outsidePublishedHours");
  });
});

describe("time held for a booking that is not confirmed yet", () => {
  type Hold = Parameters<typeof heldSession>[1];

  /** A host booking 10:30–11:30, inside the published hours. */
  function heldSession(
    id: string,
    shape: {
      appointmentType?: string;
      status?: string;
      bookingSource?: string;
      isTentative: boolean;
      completionStatus?: string;
      payments?: { expiresAt: Date; paymentStatus: string }[];
    },
  ) {
    const request = {
      status: shape.status ?? "PENDING",
      bookingSource: shape.bookingSource ?? "DIRECT_CHECKOUT",
      consultationPlan: { title: "Spanish B1" },
      requestedBy: { user: { name: "Charlotte Reid" } },
    };
    const isTrial = shape.appointmentType === "TRIAL";
    return {
      id,
      appointmentType: shape.appointmentType ?? "CONSULTATION",
      consultation: isTrial ? null : request,
      mentorship: null,
      trial: isTrial
        ? { learnerProfile: { user: { name: "Charlotte Reid" } } }
        : null,
      payments: shape.payments ?? [],
      occurrences: [
        {
          id: `occ-${id}`,
          startsAt: new Date("2026-09-07T10:30:00.000Z"),
          endsAt: new Date("2026-09-07T11:30:00.000Z"),
          isTentative: shape.isTentative,
          completionStatus: shape.completionStatus ?? "SCHEDULED",
        },
      ],
    };
  }

  const LIVE_PAYMENT = [
    {
      expiresAt: new Date("2026-09-07T10:20:00.000Z"),
      paymentStatus: "PENDING",
    },
  ];

  const HOLDS: [string, Hold][] = [
    ["an unpaid checkout hold", { isTentative: true, payments: LIVE_PAYMENT }],
    [
      "a request awaiting the expert's answer",
      { isTentative: true, bookingSource: "REQUEST_SUBMITTED" },
    ],
    [
      "an approved request awaiting payment, whose rows the allocator wrote",
      {
        isTentative: false,
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        payments: LIVE_PAYMENT,
      },
    ],
    ["an unpaid trial", { isTentative: true, appointmentType: "TRIAL" }],
  ];

  it.each(HOLDS)("flags %s for the owning expert", async (_what, shape) => {
    mockedSession.mockResolvedValue(OWNER);
    mockedAppointments.mockResolvedValue([heldSession("held", shape)]);
    const { cells } = await read(DETAIL_QUERY);

    for (const time of ["10:30", "11:00"]) {
      expect(at(cells, time)).toMatchObject({
        bookingStatus: "fully-booked",
        onHold: true,
      });
      expect(at(cells, time)).not.toHaveProperty("outsidePublishedHours");
    }
    expect(at(cells, "10:00")).not.toHaveProperty("onHold");
  });

  it("flags it for staff too", async () => {
    mockedSession.mockResolvedValue(STAFF);
    mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "10:30")).toMatchObject({ onHold: true });
  });

  it.each<[string, Hold]>([
    ["a confirmed session", { isTentative: false, status: "APPROVED" }],
    [
      // A reschedule puts the parent back to PENDING; its other sessions stay confirmed.
      "a confirmed session of a booking being moved",
      { isTentative: false, status: "PENDING" },
    ],
    [
      "a session released for a reschedule",
      { isTentative: true, status: "PENDING", completionStatus: "RESCHEDULED" },
    ],
  ])("does not flag %s", async (_what, shape) => {
    mockedSession.mockResolvedValue(OWNER);
    mockedAppointments.mockResolvedValue([heldSession("held", shape)]);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "10:30")).toMatchObject({ bookingStatus: "fully-booked" });
    expect(at(cells, "10:30")).not.toHaveProperty("onHold");
  });

  it("is booked, not on hold, where a confirmed session shares the half-hour", async () => {
    mockedSession.mockResolvedValue(OWNER);
    mockedAppointments.mockResolvedValue([
      heldSession("held", HOLDS[0][1]),
      hostSession(
        "confirmed",
        "2026-09-07T11:00:00.000Z",
        "2026-09-07T11:30:00.000Z",
      ),
    ]);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "10:30")).toMatchObject({ onHold: true });
    expect(at(cells, "11:00")).not.toHaveProperty("onHold");
  });

  describe("where someone else in the booking is busy too", () => {
    /** Another party's own row over the first half-hour of the host's hold. */
    const elsewhere = (shape: Hold) => {
      const row = heldSession("elsewhere", shape);
      row.occurrences[0].endsAt = new Date("2026-09-07T11:00:00.000Z");
      return row;
    };
    const hold = () => heldSession("held", HOLDS[0][1]);

    /** The host's list holds the hold; the other party's list is `theirs`. */
    function otherParty(
      who: "learner" | "co-host",
      theirs: ReturnType<typeof heldSession>[],
    ): string {
      mockedSession.mockResolvedValue(OWNER);
      mockedAppointments.mockImplementation(
        async ({
          include,
          where,
        }: {
          include: Record<string, unknown>;
          where: unknown;
        }) => {
          if ("trial" in include) return [hold()];
          const coHostRead = JSON.stringify(where).includes("cohost-1");
          return coHostRead === (who === "co-host") ? theirs : [];
        },
      );
      if (who === "learner") {
        return `${DETAIL_QUERY}&consulteeUserId=user-learner`;
      }
      (prisma.class.findFirst as jest.Mock).mockResolvedValue({
        appointment: { id: "appt-class" },
        classPlan: {
          collaborators: [
            {
              expertProfileId: "cohost-1",
              expertProfile: { id: "cohost-1", userId: "user-cohost" },
            },
          ],
        },
      });
      return `${DETAIL_QUERY}&classId=class-1`;
    }

    it.each([
      [
        "the learner's confirmed session",
        "learner",
        { isTentative: false, status: "APPROVED" },
      ],
      [
        "a co-host's confirmed session",
        "co-host",
        { isTentative: false, status: "APPROVED" },
      ],
      // Another party's row is busy time and nothing more, hold or not.
      ["the learner's own hold elsewhere", "learner", { isTentative: true }],
    ] as ["string", "learner" | "co-host", Hold][])(
      "%s over the hold reads booked, and the rest of the hold stays on hold",
      async (_what, who, shape) => {
        const { cells } = await read(otherParty(who, [elsewhere(shape)]));

        expect(at(cells, "10:30")).toMatchObject({
          bookingStatus: "fully-booked",
        });
        expect(at(cells, "10:30")).not.toHaveProperty("onHold");
        expect(at(cells, "11:00")).toMatchObject({ onHold: true });
      },
    );

    it("stays on hold when the other party's list only repeats the hold itself", async () => {
      const { cells } = await read(otherParty("learner", [hold()]));

      expect(at(cells, "10:30")).toMatchObject({ onHold: true });
      expect(at(cells, "11:00")).toMatchObject({ onHold: true });
    });

    it("tells the detail viewer nothing more about the other party's row", async () => {
      const { cells } = await read(
        otherParty("learner", [
          elsewhere({ isTentative: false, status: "APPROVED" }),
        ]),
      );

      expect(at(cells, "10:30")?.overlappingAppointments).toEqual([
        expect.objectContaining({ id: "held" }),
      ]);
    });
  });

  it("carries both facts for a hold outside the published hours", async () => {
    mockedSession.mockResolvedValue(OWNER);
    const held = heldSession("held", HOLDS[0][1]);
    held.occurrences[0].startsAt = new Date("2026-09-07T13:00:00.000Z");
    held.occurrences[0].endsAt = new Date("2026-09-07T13:30:00.000Z");
    mockedAppointments.mockResolvedValue([held]);
    const { cells } = await read(DETAIL_QUERY);

    expect(at(cells, "13:00")).toMatchObject({
      onHold: true,
      outsidePublishedHours: true,
    });
  });

  it("adds no read: the detail viewer's grid still asks for one appointment list", async () => {
    mockedSession.mockResolvedValue(OWNER);
    mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
    await read(DETAIL_QUERY);

    expect(mockedAppointments).toHaveBeenCalledTimes(1);
    expect(mockedProfile).toHaveBeenCalledTimes(1);
    const [{ include }] = mockedAppointments.mock.calls[0];
    expect(Object.keys(include).sort()).toEqual([
      "class",
      "consultation",
      "mentorship",
      "occurrences",
      "payments",
      "trial",
      "webinar",
    ]);
    expect(include.trial).toEqual({
      select: {
        learnerProfile: { select: { user: { select: { name: true } } } },
      },
    });
  });

  it("leaves the public body untouched by a hold", async () => {
    mockedAppointments.mockResolvedValue([heldSession("held", HOLDS[0][1])]);
    const { body, cells } = await read(DAY_QUERY);

    expect(at(cells, "10:30")).toEqual({
      slotId: "custom-1-1788777000000",
      dateInISO: "2026-09-07T10:30:00.000Z",
      dayOfWeek: "MONDAY",
      startsAt: "2026-09-07T10:30:00.000Z",
      endsAt: "2026-09-07T11:00:00.000Z",
      availabilityWindowId: "custom-1",
      appointmentOccurrenceId: "",
      localStartTime: "10:30 AM",
      localEndTime: "11:00 AM",
      type: "CUSTOM",
      isAllocated: true,
      bookingStatus: "fully-booked",
    });
    expect(JSON.stringify(body)).not.toContain("onHold");
  });
});

describe("every other viewer", () => {
  /** The cell a session outside the hours has always produced, key for key. */
  const PUBLIC_UNCOVERED_CELL = {
    slotId: "orphan-1788786000000",
    dateInISO: "2026-09-07T13:00:00.000Z",
    dayOfWeek: "MONDAY",
    startsAt: "2026-09-07T13:00:00.000Z",
    endsAt: "2026-09-07T13:30:00.000Z",
    availabilityWindowId: "",
    appointmentOccurrenceId: "",
    localStartTime: "1:00 PM",
    localEndTime: "1:30 PM",
    type: "CUSTOM",
    isAllocated: true,
    bookingStatus: "fully-booked",
  };
  const HOST_ONLY_KEYS = [
    "outsidePublishedHours",
    "onHold",
    "overlappingAppointments",
  ];

  async function publicBody(): Promise<Body> {
    mockedSession.mockResolvedValue(null);
    return (await read(DAY_QUERY)).body;
  }

  it("the public gets the uncovered cell exactly as before, and no host-only key anywhere", async () => {
    const body = await publicBody();
    const cells = Object.values(body.data).flat();

    expect(Object.keys(body)).toEqual(["data", "leadMs"]);
    expect(at(cells, "13:00")).toEqual(PUBLIC_UNCOVERED_CELL);
    for (const key of HOST_ONLY_KEYS) {
      expect(JSON.stringify(body)).not.toContain(key);
    }
  });

  it("a signed-in learner reading their own calendar gets the public body", async () => {
    const expected = await publicBody();
    mockedSession.mockResolvedValue(LEARNER);

    expect(
      (await read(`${DAY_QUERY}&consulteeUserId=user-learner`)).body,
    ).toEqual(expected);
  });

  it("an organisation operator allocating for the expert gets the public body, without details", async () => {
    const expected = await publicBody();
    mockedSession.mockResolvedValue(ORG_ADMIN);
    mockedMembership.mockResolvedValue({ id: "membership-1" });

    expect((await read(DETAIL_QUERY)).body).toEqual(expected);
  });

  it("anyone else asking for details, another organisation's operator included, is refused", async () => {
    mockedSession.mockResolvedValue(ORG_ADMIN);
    const res = await GET(new NextRequest(`${URL_BASE}?${DETAIL_QUERY}`), {
      params,
    });
    expect(res.status).toBe(403);
  });
});

describe("the conditional request", () => {
  it("keeps a detail viewer's tag apart from the public's", async () => {
    const anonymous = await GET(new NextRequest(`${URL_BASE}?${DAY_QUERY}`), {
      params,
    });
    mockedSession.mockResolvedValue(OWNER);
    const own = await GET(new NextRequest(`${URL_BASE}?${DETAIL_QUERY}`), {
      params,
    });

    expect(own.headers.get("ETag")).toBeTruthy();
    expect(own.headers.get("ETag")).not.toBe(anonymous.headers.get("ETag"));
  });

  // The body gained fields for detail viewers, so every tag issued for the
  // older shape has to miss once.
  it("moved the marker version with the body's shape", () => {
    const marker = readFileSync(
      path.join(
        process.cwd(),
        "lib",
        "scheduling",
        "availabilityGridMarker.ts",
      ),
      "utf8",
    );
    expect(marker).toContain('const MARKER_VERSION = "av6";');
  });
});
