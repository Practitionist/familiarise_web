/**
 * The validate routes answer what a save of the same times would: each case
 * asks validate, then saves through the door its screen uses, on real Postgres.
 */
import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { PATCH as allocateClass } from "../../../app/api/bookings/classes/[classId]/allocate/route";
import { POST as validateClass } from "../../../app/api/bookings/classes/[classId]/validate/route";
import { PATCH as allocateConsultation } from "../../../app/api/bookings/consultations/[consultationId]/allocate/route";
import { POST as validateConsultation } from "../../../app/api/bookings/consultations/[consultationId]/validate/route";
import { PATCH as allocateMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/allocate/route";
import { POST as validateMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/validate/route";
import { PATCH as allocateWebinar } from "../../../app/api/bookings/webinars/[webinarId]/allocate/route";
import { POST as validateWebinar } from "../../../app/api/bookings/webinars/[webinarId]/validate/route";
import prisma from "../../../lib/prisma";
import type { SlotConflictResult } from "../../../utils/scheduling-engine/types";
import { withAppointmentLock } from "../../../utils/appointmentlock";
import { acceptProposal } from "../../../lib/booking/reschedule-respond";
import { signedIn } from "../harness-signed-in";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  seedPaidMentorship,
  type SeededHost,
} from "./harness";
import {
  halfHourStarts,
  hoursAhead,
  publishEveryHour,
  publishOnly,
} from "./harness-host";

vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      has: (_target, prop) => prop !== "then",
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);

const send = (body: object, method: "POST" | "PATCH") =>
  new NextRequest("http://localhost/x", {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
const DOORS = {
  consultation: {
    validate: (id: string, body: object) =>
      validateConsultation(send(body, "POST"), {
        params: Promise.resolve({ consultationId: id }),
      }),
    save: (id: string, body: object) =>
      allocateConsultation(send(body, "PATCH"), {
        params: Promise.resolve({ consultationId: id }),
      }),
  },
  mentorship: {
    validate: (id: string, body: object) =>
      validateMentorship(send(body, "POST"), {
        params: Promise.resolve({ mentorshipId: id }),
      }),
    save: (id: string, body: object) =>
      allocateMentorship(send(body, "PATCH"), {
        params: Promise.resolve({ mentorshipId: id }),
      }),
  },
  webinar: {
    validate: (id: string, body: object) =>
      validateWebinar(send(body, "POST"), {
        params: Promise.resolve({ webinarId: id }),
      }),
    save: (id: string, body: object) =>
      allocateWebinar(send(body, "PATCH"), {
        params: Promise.resolve({ webinarId: id }),
      }),
  },
  class: {
    validate: (id: string, body: object) =>
      validateClass(send(body, "POST"), {
        params: Promise.resolve({ classId: id }),
      }),
    save: (id: string, body: object) =>
      allocateClass(send(body, "PATCH"), {
        params: Promise.resolve({ classId: id }),
      }),
  },
};
type Kind = keyof typeof DOORS;

const signIn = (host: SeededHost) => {
  signedIn.current = {
    id: host.userId,
    role: "USER",
    expertProfileId: host.expertProfileId,
  };
};
afterEach(() => {
  signedIn.current = null;
});

async function answerOf(kind: Kind, id: string, slots: string[]) {
  const res = await DOORS[kind].validate(id, { slots });
  const { data } = (await res.json()) as { data: SlotConflictResult };
  expect(res.status).toBe(200);
  return data;
}

/** Confirms the stored times, as the requested-times dialog does. */
const confirmStored = { isAuto: false, useRequestedSlots: true };
const pick = (slots: string[]) => ({ isAuto: false, slots });

async function expectRefusedAlike(
  kind: Kind,
  id: string,
  slots: string[],
  save: object,
) {
  const answer = await answerOf(kind, id, slots);
  const saved = await DOORS[kind].save(id, save);
  const body = (await saved.json()) as { error: string; errorCode: string };
  expect(saved.ok).toBe(false);
  expect(answer.refusal).toEqual(
    expect.objectContaining({ message: body.error, errorCode: body.errorCode }),
  );
  return answer;
}

const hour = (startsAt: Date) => ({
  startsAt,
  endsAt: new Date(startsAt.getTime() + HOUR_MS),
});

/** A free one-hour request holding `startsAt` as one stored session. */
async function seedStoredRequest(host: SeededHost, startsAt: Date) {
  const booking = await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    hour(startsAt),
    {
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
    },
  );
  await prisma.consultationPlan.update({
    where: { id: booking.planId },
    data: { pricePaise: BigInt(0) },
  });
  signIn(host);
  return booking.consultationId ?? "";
}

it("a stored time that can be saved is said to be fine, from its start alone", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const at = futureAt(4, 10);
  const id = await seedStoredRequest(host, at);

  const answer = await answerOf("consultation", id, [at.toISOString()]);
  expect(answer).toMatchObject({
    refusal: null,
    conflicts: [],
    validSlots: [at.toISOString()],
  });
  // Its second half hour alone is no session, whatever the request holds.
  const half = halfHourStarts(at).slice(1);
  const partial = await answerOf("consultation", id, half);
  expect(partial.refusal?.message).toMatch(/Pick whole sessions/);
  expect(partial.validSlots).toEqual([]);
  // Asking writes nothing.
  expect(
    await prisma.consultation.findUniqueOrThrow({ where: { id } }),
  ).toMatchObject({ status: "PENDING" });
  const saved = await DOORS.consultation.save(id, confirmStored);
  expect(saved.status).toBe(200);
});

it("a clash in the second half hour of a stored session is named on the session", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const at = futureAt(4, 10);
  await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    hour(new Date(at.getTime() + HOUR_MS / 2)),
    { status: "APPROVED", isTentative: false },
  );
  const id = await seedStoredRequest(host, at);

  const answer = await answerOf("consultation", id, [at.toISOString()]);
  expect(answer.conflicts.map((c) => c.slot)).toEqual([
    at.toISOString().slice(0, 19),
  ]);
  expect(answer.validSlots).toEqual([]);
  expect(answer.refusal).not.toBeNull();
  const saved = await DOORS.consultation.save(id, confirmStored);
  expect(saved.ok).toBe(false);
});

it("a time past the booking horizon is refused, not called fine", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const at = futureAt(100, 10);
  const id = await seedStoredRequest(host, at);
  const answer = await expectRefusedAlike(
    "consultation",
    id,
    [at.toISOString()],
    confirmStored,
  );
  expect(answer.validSlots).toEqual([]);
});

it("a stored time outside today's hours is noted and still saved; a new one is refused", async () => {
  const host = await seedHost();
  const at = futureAt(4, 10);
  await publishOnly(host, hour(futureAt(4, 15)));
  const id = await seedStoredRequest(host, at);

  const fresh = halfHourStarts(futureAt(4, 12));
  await expectRefusedAlike("consultation", id, fresh, pick(fresh));

  const answer = await answerOf("consultation", id, [at.toISOString()]);
  expect(answer.refusal).toBeNull();
  expect(answer.outsideAvailability).toHaveLength(1);
  const saved = await DOORS.consultation.save(id, confirmStored);
  expect(saved.status).toBe(200);
});

it("a clash hidden behind closed hours is still a refusal", async () => {
  const host = await seedHost();
  const at = futureAt(4, 10);
  await publishOnly(host, hour(futureAt(4, 15)));
  await seedOneToOne("consultation", host, await seedLearner(), hour(at), {
    status: "APPROVED",
    isTentative: false,
  });
  const id = await seedStoredRequest(host, at);
  const answer = await answerOf("consultation", id, [at.toISOString()]);
  expect(answer.refusal?.message).toMatch(/is taken by your consultation/);
  const saved = await DOORS.consultation.save(id, confirmStored);
  expect(saved.ok).toBe(false);
  expect((await saved.json()).error).toBe(answer.refusal?.message);
});

it("a client's proposal under 24 hours away is judged as the accept is", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    hour(futureAt(6, 10)),
    {
      status: "APPROVED",
      isTentative: true,
      completionStatus: "RESCHEDULED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const soon = halfHourStarts(hoursAhead(6));
  const proposal = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: booking.appointmentId,
      initiatorRole: "LEARNER",
      initiatedById: learner.userId,
      releasedOccurrenceIds: [booking.occurrenceId],
      originStatus: "APPROVED",
      expiresAt: new Date(Date.now() + 5 * HOUR_MS),
      openForAppointmentId: booking.appointmentId,
      proposedTimes: {
        create: soon.map((iso) => ({
          startsAt: new Date(iso),
          endsAt: new Date(new Date(iso).getTime() + HOUR_MS / 2),
          proposedById: learner.userId,
        })),
      },
    },
  });
  signIn(host);
  const id = booking.consultationId ?? "";
  expect((await answerOf("consultation", id, soon)).refusal).toBeNull();
  // The same notice without the proposal needs the client's acceptance.
  const other = halfHourStarts(hoursAhead(8));
  await expectRefusedAlike("consultation", id, other, pick(other));

  const accepted = await withAppointmentLock(booking.appointmentId, (lock) =>
    acceptProposal({
      rescheduleRequestId: proposal.id,
      eventType: "consultation",
      eventId: id,
      resolvedById: host.userId,
      heldAppointmentLock: lock,
    }),
  );
  expect(accepted).toMatchObject({ done: true });
});

it("a plan week's stored times save at any count; new picks must fill it", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const periodStart = futureAt(1, 0);
  const { mentorshipId, appointmentId } = await seedPaidMentorship(
    host,
    learner,
    periodStart,
  );
  signIn(host);
  const fresh = halfHourStarts(futureAt(3, 10));
  const short = await expectRefusedAlike(
    "mentorship",
    mentorshipId,
    fresh,
    pick(fresh),
  );
  expect(short.refusal?.errorCode).toBe("SLOT_SHORTAGE");

  const at = futureAt(2, 10);
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId,
      ordinal: 1,
      ...hour(at),
      isTentative: true,
      expertProfileId: host.expertProfileId,
      completionStatus: "SCHEDULED",
    },
  });
  const answer = await answerOf("mentorship", mentorshipId, [at.toISOString()]);
  expect(answer).toMatchObject({
    refusal: null,
    validSlots: [at.toISOString()],
  });
  const saved = await DOORS.mentorship.save(mentorshipId, confirmStored);
  expect(saved.status).toBe(200);
});

it("a class or webinar pick is refused for the count the save refuses", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  signIn(host);
  const classPlan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(60_000),
      totalSessions: 4,
      sessionsPerWeek: 2,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: {
      classPlanId: classPlan.id,
      status: "DRAFT",
      schedulingTimezone: "UTC",
    },
  });
  const one = halfHourStarts(futureAt(5, 10));
  const answer = await expectRefusedAlike("class", cls.id, one, pick(one));
  expect(answer.validSlots).toEqual([]);

  const webinarPlan = await prisma.webinarPlan.create({
    data: {
      title: "Database tier webinar",
      pricePaise: BigInt(50_000),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const webinar = await prisma.webinar.create({
    data: { webinarPlanId: webinarPlan.id },
  });
  const half = one.slice(0, 1);
  await expectRefusedAlike("webinar", webinar.id, half, pick(half));
  expect((await answerOf("webinar", webinar.id, one)).refusal).toBeNull();
  expect((await DOORS.webinar.save(webinar.id, pick(one))).status).toBe(200);
  // A re-plan over its own time is not a clash with itself.
  expect(await answerOf("webinar", webinar.id, one)).toMatchObject({
    refusal: null,
    conflicts: [],
    validSlots: one,
  });
});

it("a check that meets a held lock says to try again, never that the times are bad", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const at = futureAt(4, 10);
  const id = await seedStoredRequest(host, at);
  const { lockAutoAllocate, unlockAutoAllocate } =
    await import("../../../utils/appointmentlock");
  const held = await lockAutoAllocate(host.expertProfileId, 30_000);
  try {
    const res = await DOORS.consultation.validate(id, {
      slots: [at.toISOString()],
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ errorCode: "LOCK_CONTENTION" });
  } finally {
    await unlockAutoAllocate(held);
  }
});
