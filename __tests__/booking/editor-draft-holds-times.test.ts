/**
 * @jest-environment node
 */

/**
 * A draft class or webinar given a start in the editor is checked against the
 * host's and every accepted co-host's calendar and holds its sessions, on
 * create, edit and a move of its date. Every calendar read is answered by its
 * own `where`, over the rows the route itself wrote.
 */
jest.mock("next/cache", () => ({
  revalidateTag: jest.fn(),
  revalidatePath: jest.fn(),
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: async () => ({ user: { id: "host-user" } }),
}));
jest.mock("../../lib/verification", () => ({
  __esModule: true,
  checkConsultantVerification: async () => ({ isVerified: true }),
}));
jest.mock("../../utils/contentValidation", () =>
  jest.requireActual("../fixtures/content-validation-stub"),
);
jest.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: async () => ["topic-1"],
  transformNestedPlanTopics: (row: unknown) => row,
}));
jest.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: async () => true,
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: jest.requireActual("../fixtures/editor-world").editorPrisma,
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
    create: (start: Date | null, status = "DRAFT") =>
      createClass(classBody({ startDate: start?.toISOString(), status })),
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
    create: (start: Date | null, status = "DRAFT") =>
      createWebinar(webinarBody({ scheduledAt: start?.toISOString(), status })),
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
  resetEditorWorld();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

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

    it("never moves a booking a learner has paid into", async () => {
      await door.create(START);
      world.paid = 1;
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

  it("cleared of its date cannot be published in the same save", async () => {
    await door.create(START);
    const refused = await refusalOf(
      await door.edit({ start: null, status: "SCHEDULED" }),
    );
    expect(refused).toMatchObject({ status: 400, code: "EVENT_TIME_INVALID" });
    expect(world.live()).toHaveLength(door.sessions);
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
