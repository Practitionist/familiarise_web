/**
 * @vitest-environment node
 */

/**
 * What the readers of the shared busy definition decide about a draft class's
 * session, each run on its own query: the pre-save check, the auto search, the
 * co-host check and the publish re-check. The draft never blocks itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../fixtures/allocator-search.vt";
import { findAvailableSlots } from "@/lib/booking/allocation/search/find-available-slots";
import { validationRefusal } from "@/lib/booking/allocation/refusal-copy";
import {
  assertCollaboratorsAvailableForWindows,
  assertConsultantAvailableForWindows,
  CollaboratorUnavailableError,
  ConsultantScheduleConflictError,
} from "@/lib/collaborators/availability";
import type { AppointmentWithSlots } from "@/lib/booking/allocation/types";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { PickedTimesBookedError } from "@/utils/scheduling-engine/errors";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import {
  COHOST,
  eventAppointment,
  HOST,
  NOW,
  occupancyDb,
  SESSION,
  SESSION_ATOMS,
} from "../fixtures/draft-hold-world.vt";
import { freezeDateAt } from "../fixtures/frozen-date.vt";
import type { Row } from "../fixtures/mem-db.vt";

const placedDraft = () =>
  eventAppointment({ id: "draft", cohostProfileIds: [COHOST.profileId] });
const editorDraft = () =>
  eventAppointment({
    id: "draft",
    cohostProfileIds: [COHOST.profileId],
    sessions: [{ isTentative: true }],
  });

const readerDb = (appointments: Row[]) =>
  occupancyDb(appointments) as unknown as PrismaLike;

beforeEach(() => freezeDateAt(NOW.toISOString()));
afterEach(() => vi.useRealTimers());

describe("the pre-save check", () => {
  const check = (
    appointments: Row[],
    who = HOST,
    excludeAppointmentIds: string[] = [],
  ) =>
    new ScheduleValidationService(readerDb(appointments)).revalidateConflicts(
      SESSION_ATOMS,
      who.userId,
      excludeAppointmentIds,
      undefined,
      [],
      who.profileId,
    );

  it("refuses the host's picks on a placed draft's session and names them", async () => {
    const result = await check([placedDraft()]);
    expect(result.isValid).toBe(false);
    const refusal = validationRefusal(result.errors, result.conflicts);
    expect(refusal).toBeInstanceOf(PickedTimesBookedError);
    expect(refusal).toMatchObject({
      message: "One of these times is already booked. Pick another time.",
      takenSlotStarts: SESSION_ATOMS.map((atom) => atom.toISOString()),
    });
  });

  it("refuses an accepted co-host's picks on it too", async () => {
    expect((await check([placedDraft()], COHOST)).isValid).toBe(false);
  });

  it("lets the draft be planned again over its own sessions", async () => {
    expect((await check([placedDraft()], HOST, ["draft"])).isValid).toBe(true);
  });

  it("sees nothing of a draft whose sessions are tentative", async () => {
    expect((await check([editorDraft()])).isValid).toBe(true);
    expect((await check([editorDraft()], COHOST)).isValid).toBe(true);
  });
});

describe("the auto search", () => {
  const TWO_HOURS = {
    id: "custom-1",
    startsAt: SESSION.startsAt,
    endsAt: new Date(SESSION.endsAt.getTime() + 60 * 60 * 1000),
  };
  const search = (appointments: Row[], excludeAppointmentIds: string[] = []) =>
    findAvailableSlots(
      readerDb(appointments),
      {
        userId: HOST.userId,
        scheduleType: "CUSTOM",
        availabilityWindowsWeekly: [],
        availabilityWindowsCustom: [TWO_HOURS],
        hasCustomRows: true,
      },
      2,
      2,
      "consultation",
      { durationInHours: 1 },
      excludeAppointmentIds,
      [],
      undefined,
      HOST.profileId,
    );
  const hour = (startsAt: Date) => [
    startsAt,
    new Date(startsAt.getTime() + 30 * 60 * 1000),
  ];

  it("places a session after a placed draft's session, never on it", async () => {
    expect(await search([placedDraft()])).toEqual(hour(SESSION.endsAt));
  });

  it("may place the draft's own sessions where they already are", async () => {
    expect(await search([placedDraft()], ["draft"])).toEqual(
      hour(SESSION.startsAt),
    );
  });

  it("takes the hour a tentative draft session sits on", async () => {
    expect(await search([editorDraft()])).toEqual(hour(SESSION.startsAt));
  });
});

describe("a draft adding to its own saved sessions, nothing of its own left out", () => {
  const halfHours = (startsAt: Date) => [
    startsAt,
    new Date(startsAt.getTime() + 30 * 60 * 1000),
  ];
  const picked = (appointments: Row[], atoms: Date[]) =>
    new ScheduleValidationService(readerDb(appointments)).revalidateConflicts(
      atoms,
      HOST.userId,
      [],
      undefined,
      [],
      HOST.profileId,
    );

  it("takes a hand pick beside its sessions and refuses one on top of them", async () => {
    const draft = [placedDraft()];
    expect((await picked(draft, halfHours(SESSION.endsAt))).isValid).toBe(true);
    expect((await picked(draft, SESSION_ATOMS)).isValid).toBe(false);
  });

  it("auto-schedules the next session on a free time, never on a saved one", async () => {
    const draft = placedDraft();
    const placed = await findAvailableSlots(
      readerDb([draft]),
      {
        userId: HOST.userId,
        scheduleType: "CUSTOM",
        availabilityWindowsWeekly: [],
        availabilityWindowsCustom: [
          {
            id: "custom-1",
            startsAt: SESSION.startsAt,
            endsAt: new Date(SESSION.endsAt.getTime() + 60 * 60 * 1000),
          },
        ],
        hasCustomRows: true,
      },
      2,
      2,
      "class",
      { sessionDurationInHours: 1, sessionsPerWeek: 2, totalSessions: 2 },
      [],
      [draft] as unknown as AppointmentWithSlots[],
      undefined,
      HOST.profileId,
    );
    expect(placed).toEqual(halfHours(SESSION.endsAt));
  });
});

// Errors compare by name and message, as this pin intends: the clash window is not part of it.
expect.addEqualityTesters([
  (a: unknown, b: unknown) =>
    a instanceof CollaboratorUnavailableError &&
    b instanceof CollaboratorUnavailableError
      ? a.name === b.name && a.message === b.message
      : undefined,
]);

describe("the co-host check of another event", () => {
  const teamOf = (appointments: Row[]) => ({
    ...occupancyDb(appointments),
    collaborator: {
      findMany: vi.fn().mockResolvedValue([
        {
          expertProfileId: COHOST.profileId,
          expertProfile: { user: { id: COHOST.userId, name: "Bea" } },
        },
      ]),
    },
  });
  const check = (appointments: Row[], excludeAppointmentIds: string[] = []) =>
    assertCollaboratorsAvailableForWindows(
      teamOf(appointments) as unknown as Tx,
      {
        planType: "CLASS",
        planId: "plan-being-scheduled",
        windows: [SESSION],
        excludeAppointmentIds,
      },
    );

  it("refuses a time a co-host's placed draft holds", async () => {
    await expect(check([placedDraft()])).rejects.toEqual(
      new CollaboratorUnavailableError(["Bea"]),
    );
  });

  it("passes the draft's own sessions when the draft is the event being placed", async () => {
    await expect(check([placedDraft()], ["draft"])).resolves.toBeUndefined();
  });

  it("passes a time only a tentative draft session sits on", async () => {
    await expect(check([editorDraft()])).resolves.toBeUndefined();
  });
});

describe("publishing a draft", () => {
  const recheck = (appointments: Row[]) =>
    assertConsultantAvailableForWindows(
      occupancyDb(appointments) as unknown as Tx,
      {
        expertProfileId: HOST.profileId,
        consultantUserId: HOST.userId,
        windows: [SESSION],
        excludeAppointmentIds: ["draft"],
      },
    );

  it("is not blocked by the draft's own sessions", async () => {
    await expect(recheck([placedDraft()])).resolves.toBeUndefined();
  });

  it("is refused when another draft's confirmed session holds the time", async () => {
    const refused = recheck([
      editorDraft(),
      eventAppointment({ id: "another-draft" }),
    ]);
    await expect(refused).rejects.toBeInstanceOf(
      ConsultantScheduleConflictError,
    );
    await expect(refused).rejects.toMatchObject({
      message:
        "That time conflicts with another confirmed session on your calendar.",
      window: SESSION,
    });
  });

  it("is not blocked by another draft whose sessions are tentative", async () => {
    const other = eventAppointment({
      id: "another-draft",
      sessions: [{ isTentative: true }],
    });
    await expect(recheck([editorDraft(), other])).resolves.toBeUndefined();
  });
});
