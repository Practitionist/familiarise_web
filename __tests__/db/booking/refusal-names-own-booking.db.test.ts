/**
 * A save refused because a picked time is booked names the expert's own booking in the way, draft or published,
 * on real Postgres. Anyone else, and a time only the learner is busy at, still reads that the time is booked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { PlatformRole } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { PATCH as allocateMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/allocate/route";
import { POST as validateMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/validate/route";
import { formatInViewerZone } from "../../../lib/time/viewer-zone";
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
import { halfHourStarts, publishEveryHour } from "./harness-host";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
afterEach(() => {
  signedIn.current = null;
});

const ZONE = "Asia/Kolkata";
const TAKEN_AT = futureAt(2, 8);

/** A paid plan of the host with its first week open, and the host signed in. */
async function planToPlace() {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const { mentorshipId } = await seedPaidMentorship(
    host,
    learner,
    new Date(Date.now() - HOUR_MS),
  );
  const as = (user: { userId: string }, role: PlatformRole = "USER") => {
    signedIn.current = {
      id: user.userId,
      role,
      timezone: ZONE,
      expertProfileId:
        user.userId === host.userId ? host.expertProfileId : undefined,
    };
  };
  as(host);
  const ask = async (
    door: typeof allocateMentorship | typeof validateMentorship,
    method: string,
    body: object,
  ) => {
    const res = await door(
      new NextRequest("http://localhost/x", {
        method,
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ mentorshipId }) },
    );
    return res.json();
  };
  const slots = halfHourStarts(TAKEN_AT);
  return {
    host,
    learner,
    as,
    save: () =>
      ask(allocateMentorship, "PATCH", {
        isAuto: false,
        slots,
        allowPartial: true,
      }),
    check: () => ask(validateMentorship, "POST", { slots }),
  };
}

/** A class of the host with one confirmed session at the picked time. */
async function classAt(host: SeededHost, status: "DRAFT" | "SCHEDULED") {
  const { title, id } = await prisma.classPlan.create({
    data: {
      title: `Interview class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(50_000),
      expertProfileId: host.expertProfileId,
      durationInMonths: 1,
      sessionsPerWeek: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
    },
    select: { id: true, title: true },
  });
  const cls = await prisma.class.create({
    data: {
      classPlanId: id,
      status,
      schedulingPeriodStartsAt: new Date(),
      schedulingPeriodEndsAt: futureAt(30, 0),
    },
  });
  await prisma.appointment.create({
    data: {
      appointmentType: "CLASS",
      classId: cls.id,
      occurrences: {
        create: {
          ordinal: 1,
          startsAt: TAKEN_AT,
          endsAt: new Date(TAKEN_AT.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
        },
      },
    },
  });
  return title;
}

const day = formatInViewerZone(TAKEN_AT, ZONE, "EEE d MMM");

describe("the expert's own booking in the way", () => {
  it.each([
    ["DRAFT", "draft class"],
    ["SCHEDULED", "class"],
  ] as const)(
    "is named with its time, a %s one as a %s",
    async (status, kind) => {
      const { host, save, check } = await planToPlace();
      const title = await classAt(host, status);
      const { error, ...refusal } = await save();
      expect(refusal).toMatchObject({ errorCode: "SLOT_TAKEN" });
      expect(error).toMatch(
        new RegExp(
          `^${day}, 1:30 . 2:30 PM is taken by your ${kind} “${title}”\\. Pick another time\\.$`,
        ),
      );
      // Asking first says the same as saving.
      expect((await check()).data.refusal.message).toBe(error);
    },
    40_000,
  );
});

it("is not named to staff who place the times for the expert", async () => {
  const { host, as, save } = await planToPlace();
  const title = await classAt(host, "DRAFT");
  as(await seedLearner(), "ADMIN");
  const { error } = await save();
  expect(error).toMatch(/already booked/);
  expect(error).not.toContain(title);
}, 40_000);

it("says nothing of a booking the learner has with another expert", async () => {
  const { learner, save } = await planToPlace();
  const other = await seedOneToOne(
    "consultation",
    await seedHost(),
    learner,
    {
      startsAt: TAKEN_AT,
      endsAt: new Date(TAKEN_AT.getTime() + HOUR_MS),
    },
    { status: "APPROVED", isTentative: false },
  );
  const plan = await prisma.consultationPlan.findUniqueOrThrow({
    where: { id: other.planId },
  });
  const { error } = await save();
  expect(error).toBe(
    "One of these times is already booked. Pick another time.",
  );
  expect(error).not.toContain(plan.title);
}, 40_000);
