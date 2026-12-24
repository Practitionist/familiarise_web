/**
 * @vitest-environment node
 */

/**
 * A draft class or webinar given a start in the editor is checked against the
 * host's and every accepted co-host's calendar and holds its sessions, on
 * create, edit and a move of its date. Every calendar read is answered by its
 * own `where`, over the rows the route itself wrote.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
const signedIn = vi.hoisted(() => ({ id: "host-user" }));
vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: async () => ({ user: signedIn }),
}));
vi.mock("../../lib/auth-helpers", async (original) => ({
  ...(await original<typeof import("@/lib/auth-helpers")>()),
  requireOrgAccess: async () => ({ member: { id: "manager-membership" } }),
}));
vi.mock("../../lib/verification", () => ({
  __esModule: true,
  checkExpertVerification: async () => ({ isVerified: true }),
}));
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);
vi.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: async () => ["topic-1"],
  transformNestedPlanTopics: (row: unknown) => row,
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: async () => true,
}));
vi.mock("../../lib/prisma", async () => ({
  __esModule: true,
  default: (
    await vi.importActual<typeof import("../fixtures/editor-world")>(
      "../fixtures/editor-world",
    )
  ).editorPrisma,
}));

import "../fixtures/host-time-locks-free";
import {
  PATCH as patchClass,
  POST as createClass,
} from "@/app/api/bookings/classes/crud-with-plan/route";
import {
  PATCH as patchWebinar,
  POST as createWebinar,
} from "@/app/api/bookings/webinars/crud-with-plan/route";
import { validateSlotAvailability } from "@/lib/payments/checkout/occupancy-validate";
import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { SlotTakenError } from "@/lib/booking/booking-rule-error";
import { COHOST, eventAppointment, HOST } from "../fixtures/draft-hold-world";
import {
  classBody,
  editorPrisma,
  resetEditorWorld,
  SECOND_COHOST,
  webinarBody,
  world,
} from "../fixtures/editor-world";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Mondays at 10:00 UTC, 15:30 in the host's Kolkata. */
const START = new Date("2031-03-03T10:00:00.000Z");
const LATER = new Date("2031-04-07T12:00:00.000Z");
const at = (start: Date, weeks: number) =>
  new Date(start.getTime() + weeks * 7 * DAY);
const hourFrom = (startsAt: Date) => ({
  startsAt,
  endsAt: new Date(startsAt.getTime() + HOUR),
});

const KINDS = [
  {
    kind: "class" as const,
    sessions: 4,
    create: (start: Date | null, status = "DRAFT", organizationId?: string) =>
      createClass(
        classBody({ startDate: start?.toISOString(), status, organizationId }),
      ),
    edit: (body: { start?: Date | null; status?: string }) =>
      patchClass(
        classBody({
          id: "plan-1",
          classId: world.eventId,
          status: body.status ?? "DRAFT",
          startDate:
            body.start === undefined
              ? world.periodStart
              : (body.start?.toISOString() ?? null),
        }),
      ),
  },
  {
    kind: "webinar" as const,
    sessions: 1,
    create: (start: Date | null, status = "DRAFT", organizationId?: string) =>
      createWebinar(
        webinarBody({
          scheduledAt: start?.toISOString(),
          status,
          organizationId,
        }),
      ),
    edit: (body: { start?: Date | null; status?: string }) =>
      patchWebinar(
        webinarBody({
          id: "plan-1",
          webinarId: world.eventId,
          status: body.status ?? "DRAFT",
          scheduledAt:
            body.start === undefined
              ? (world.live()[0]?.startsAt as Date | undefined)?.toISOString()
              : (body.start?.toISOString() ?? null),
        }),
      ),
  },
];

const refusalOf = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as { error: string; code?: string }),
});
const heldTimes = () =>
  world
    .live()
    .map((s) => ({ startsAt: s.startsAt, isTentative: s.isTentative }));
const bookedBy = (
  host: { profileId: string; userId: string },
  startsAt: Date,
) =>
  eventAppointment({
    id: "sold",
    status: "SCHEDULED",
    host,
    sessions: [hourFrom(startsAt)],
  });

beforeEach(() => {
  signedIn.id = HOST.userId;
  resetEditorWorld();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe.each(KINDS)("a draft $kind typed in the editor", (door) => {
  const lastWeek = door.sessions - 1;

  it("holds every session it was given", async () => {
    expect((await door.create(START)).status).toBe(201);
    expect(heldTimes()).toEqual(
      Array.from({ length: door.sessions }, (_, week) => ({
        startsAt: at(START, week),
        isTentative: false,
      })),
    );
  });

  it("with no start saves with no sessions", async () => {
    expect((await door.create(null)).status).toBe(201);
    expect(world.live()).toEqual([]);
  });

  it("is refused over a sold booking, naming the time, and saves nothing", async () => {
    world.appointments.push(bookedBy(HOST, at(START, lastWeek)));
    const refused = await refusalOf(await door.create(START));
    expect(refused).toMatchObject({ status: 409, code: "SCHEDULE_CONFLICT" });
    expect(refused.error).toMatch(
      /^You already have something booked at Mon \d+ Mar, 3:30 PM/,
    );
    expect(world.eventId).toBeUndefined();
  });

  it.each([
    [
      "a manager reads the expert's name and the time's zone",
      "org-manager",
      /^Asha Rao is already booked at Mon \d+ Mar, 3:30 PM (IST|GMT\+5:30)\. Pick another time\.$/,
    ],
    [
      "an expert who manages it still reads You",
      HOST.userId,
      /^You already have something booked at Mon \d+ Mar, 3:30 PM\. Pick another time\.$/,
    ],
  ])(
    "for an organisation is refused over a sold booking: %s",
    async (_who, userId, sentence) => {
      signedIn.id = userId;
      world.appointments.push(bookedBy(HOST, at(START, lastWeek)));
      const refused = await refusalOf(
        await door.create(START, "SCHEDULED", "org-1"),
      );
      expect(refused).toMatchObject({ status: 409, code: "SCHEDULE_CONFLICT" });
      expect(refused.error).toMatch(sentence);
    },
  );

  it("is refused over another draft's sessions", async () => {
    await door.create(START);
    world.nextEvent();
    const refused = await refusalOf(await door.create(START));
    expect(refused).toMatchObject({ status: 409, code: "SCHEDULE_CONFLICT" });
  });

  it("keeps a 1:1 from being sold on its time", async () => {
    await door.create(START);
    await expect(
      validateSlotAvailability(
        editorPrisma as unknown as Tx,
        {
          appointmentType: "CONSULTATION",
          startsAt: START.toISOString(),
          endsAt: hourFrom(START).endsAt.toISOString(),
        } as CheckoutInput,
        undefined,
        HOST.userId,
        null,
        HOST.profileId,
      ),
    ).rejects.toBeInstanceOf(SlotTakenError);
  });

  describe("given or moved to another date", () => {
    it.each([
      ["with no sessions yet", null],
      ["with sessions", START],
    ])(
      "%s holds the new times on the same booking row",
      async (_what, from) => {
        await door.create(from);
        const rowsBefore = world.appointments.map((a) => a.id);
        expect((await door.edit({ start: LATER })).status).toBe(200);
        expect(heldTimes()).toEqual(
          Array.from({ length: door.sessions }, (_, week) => ({
            startsAt: at(LATER, week),
            isTentative: false,
          })),
        );
        expect(world.appointments).toHaveLength(1);
        expect([world.appointmentId()]).toEqual(
          expect.arrayContaining(rowsBefore),
        );
      },
    );

    it("is refused over the host's booking and keeps the times it had", async () => {
      await door.create(START);
      world.appointments.push(bookedBy(HOST, LATER));
      const refused = await refusalOf(await door.edit({ start: LATER }));
      expect(refused).toMatchObject({ status: 409, code: "SCHEDULE_CONFLICT" });
      expect(world.live()[0].startsAt).toEqual(START);
    });

    it("is refused while a co-host is busy, and names them", async () => {
      await door.create(START);
      world.addCohost({ hours: "always" });
      world.appointments.push(bookedBy(COHOST, LATER));
      const refused = await refusalOf(await door.edit({ start: LATER }));
      expect(refused).toMatchObject({ status: 409, code: "SCHEDULE_CONFLICT" });
      expect(refused.error).toMatch(
        /^Meera is already booked at Mon 7 Apr, 5:30 PM/,
      );
      expect(world.live()[0].startsAt).toEqual(START);
    });

    it("is refused outside a co-host's published hours", async () => {
      await door.create(START);
      world.addCohost({ hours: "never" });
      const refused = await refusalOf(await door.edit({ start: LATER }));
      expect(refused).toMatchObject({
        status: 409,
        code: "COHOST_OUTSIDE_HOURS",
      });
      expect(refused.error).toMatch(
        /Meera's published hours don't cover Mon 7 Apr/,
      );
      expect(world.live()[0].startsAt).toEqual(START);
    });

    it("never moves a booking a learner holds a seat on", async () => {
      await door.create(START);
      world.seats = 1;
      const refused = await refusalOf(await door.edit({ start: LATER }));
      expect(refused.status).toBe(400);
      expect(world.live()[0].startsAt).toEqual(START);
    });
  });

  it("cleared of its date frees its sessions and keeps its booking row", async () => {
    await door.create(START);
    const row = world.appointmentId();
    expect((await door.edit({ start: null })).status).toBe(200);
    expect(world.live()).toEqual([]);
    expect(world.appointmentId()).toBe(row);
  });

  it.each([
    ["a cleared date", { start: null }],
    ["another date", { start: LATER }],
    ["another date, published", { start: LATER, status: "SCHEDULED" }],
  ])(
    "published in another tab meanwhile, a draft save with %s changes nothing",
    async (_what, edit) => {
      await door.create(START);
      const before = heldTimes();
      world.publishedMeanwhile();
      const refused = await refusalOf(await door.edit(edit));
      expect(refused).toMatchObject({
        status: 409,
        code: "ILLEGAL_TRANSITION",
      });
      expect(world.status).toBe("SCHEDULED");
      expect(heldTimes()).toEqual(before);
    },
  );

  it("published in another tab meanwhile, a draft save that leaves its date alone keeps it published", async () => {
    await door.create(START);
    const before = heldTimes();
    world.publishedMeanwhile();
    expect((await door.edit({})).status).toBe(200);
    expect(world.status).toBe("SCHEDULED");
    expect(heldTimes()).toEqual(before);
  });

  describe("saved before drafts held their times", () => {
    beforeEach(async () => {
      await door.create(START);
      for (const session of world.live()) session.isTentative = true;
      world.appointments.push(bookedBy(HOST, START));
    });

    it("still saves an edit that leaves its date alone", async () => {
      expect((await door.edit({})).status).toBe(200);
      expect(heldTimes()[0]).toEqual({ startsAt: START, isTentative: true });
    });

    it("is checked when it is published, and confirmed once the time is free", async () => {
      expect((await door.edit({ status: "SCHEDULED" })).status).toBe(409);
      world.appointments.pop();
      expect((await door.edit({ status: "SCHEDULED" })).status).toBe(200);
      expect(world.live().every((s) => s.isTentative === false)).toBe(true);
    });
  });
});

describe("a class with two busy co-hosts", () => {
  const [door] = KINDS;
  const refusalWhile = async (meera: Date, tomas: Date) => {
    await door.create(START);
    world.addCohost({ hours: "always" });
    world.addCohost({ hours: "always" });
    world.appointments.push(
      { ...bookedBy(COHOST, meera), id: "sold-meera" },
      { ...bookedBy(SECOND_COHOST, tomas), id: "sold-tomas" },
    );
    return (await refusalOf(await door.edit({ start: LATER }))).error;
  };

  it("names only the one busy at the session it shows", async () => {
    expect(await refusalWhile(at(LATER, 1), LATER)).toBe(
      "Tomas is already booked at Mon 7 Apr, 5:30 PM. Pick another time.",
    );
  });

  it("names both when both are busy then", async () => {
    expect(await refusalWhile(LATER, LATER)).toBe(
      "Meera, Tomas are already booked at Mon 7 Apr, 5:30 PM. Pick another time.",
    );
  });
});

describe("published with no times", () => {
  const [klass, webinar] = KINDS;

  it("a new class is public and has a booking to wait on, with no sessions", async () => {
    expect((await klass.create(null, "SCHEDULED")).status).toBe(201);
    expect(world.status).toBe("SCHEDULED");
    expect(world.live()).toEqual([]);
    expect(world.appointmentId()).toBeTruthy();
  });

  it("a draft class goes public and gets its booking", async () => {
    await klass.create(null);
    expect(world.appointmentId()).toBeUndefined();
    expect((await klass.edit({ status: "SCHEDULED" })).status).toBe(200);
    expect(world.status).toBe("SCHEDULED");
    expect(world.appointmentId()).toBeTruthy();
  });

  it("a class cleared of its date keeps the booking it had", async () => {
    await klass.create(START);
    const booking = world.appointmentId();
    const saved = await klass.edit({ start: null, status: "SCHEDULED" });
    expect(saved.status).toBe(200);
    expect(world.live()).toEqual([]);
    expect(world.appointmentId()).toBe(booking);
  });

  it("a webinar is still refused, and keeps its time", async () => {
    await webinar.create(START);
    const refused = await refusalOf(
      await webinar.edit({ start: null, status: "SCHEDULED" }),
    );
    expect(refused).toMatchObject({ status: 400, code: "EVENT_TIME_INVALID" });
    expect(world.live()).toHaveLength(1);
  });
});

describe.each(KINDS)("a published $kind's time in the editor", (door) => {
  const publishedThenMoved = async () => {
    await door.create(START, "SCHEDULED");
    return door.edit({ start: LATER, status: "SCHEDULED" });
  };

  it("is locked while someone holds a seat, and the refusal names Move", async () => {
    world.seats = 1;
    const refused = await refusalOf(await publishedThenMoved());
    expect(refused.status).toBe(400);
    expect(refused.error).toMatch(/Use Move on the booking page/);
  });

  it("is free once everyone who paid has left, as Set times has it", async () => {
    world.paid = 2;
    expect((await publishedThenMoved()).status).toBe(200);
  });
});
