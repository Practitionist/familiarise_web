/**
 * Pinning a batch's recording source on real Postgres: the plan row lock and
 * the rules inside the update's `where`, the not-self CHECK, two hosts
 * setting the pin at once, and the picker's learner count.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  isPrivileged: (role: string | null | undefined) =>
    role === "ADMIN" || role === "STAFF",
  requireApiAuth: vi.fn(),
}));

import prisma from "../../lib/prisma";
import {
  loadRecordingSource,
  setRecordingSource,
} from "../../lib/stream/recording-sharing";
import { recordingSourceOptionLabel } from "../../lib/stream/recording-sharing-contract";
import {
  HOUR_MS,
  seedLearner,
  seedHost,
  type SeededHost,
} from "./booking/harness";

const DAY_MS = 24 * HOUR_MS;

async function seedPlan(host: SeededHost) {
  return prisma.classPlan.create({
    data: {
      title: "Database tier class",
      pricePaise: BigInt(50_000),
      expertProfileId: host.expertProfileId,
    },
  });
}

/** A batch whose first session starts `startsInDays` from now (negative: already held). */
async function seedBatch(
  host: SeededHost,
  classPlanId: string,
  startsInDays: number,
  startsAt = new Date(Date.now() + startsInDays * DAY_MS),
) {
  const klass = await prisma.class.create({ data: { classPlanId } });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: klass.id },
    select: { id: true },
  });
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: true,
      expertProfileId: host.expertProfileId,
    },
  });
  return { ...klass, appointmentId: appointment.id };
}

const pinOf = async (id: string) =>
  (
    await prisma.class.findUniqueOrThrow({
      where: { id },
      select: { sharedRecordingsFromId: true },
    })
  ).sharedRecordingsFromId;

describe("setRecordingSource", () => {
  it("pins a held batch of the same plan, refuses the rest, and clears", async () => {
    const host = await seedHost();
    const owner = {
      id: host.userId,
      role: "USER",
      expertProfileId: host.expertProfileId,
    };
    const plan = await seedPlan(host);
    const held = await seedBatch(host, plan.id, -30);
    const target = await seedBatch(host, plan.id, 5);
    const notStarted = await seedBatch(host, plan.id, 40);
    const otherPlan = await seedBatch(host, (await seedPlan(host)).id, -30);
    const set = (sourceId: string | null, actor = owner) =>
      setRecordingSource("class", target.id, sourceId, actor, new Date());

    await expect(set(held.id)).resolves.toEqual({ sourceId: held.id });
    expect(await pinOf(target.id)).toBe(held.id);

    await expect(set(otherPlan.id)).rejects.toMatchObject({
      code: "SHARE_SOURCE_OTHER_PLAN",
    });
    await expect(set(notStarted.id)).rejects.toMatchObject({
      code: "SHARE_SOURCE_NOT_STARTED",
    });
    await expect(set(target.id)).rejects.toMatchObject({
      code: "SHARE_SOURCE_SELF",
    });
    const stranger = await seedHost();
    await expect(
      set(null, {
        id: stranger.userId,
        role: "USER",
        expertProfileId: stranger.expertProfileId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await pinOf(target.id)).toBe(held.id);

    await expect(set(null)).resolves.toEqual({ sourceId: null });
    expect(await pinOf(target.id)).toBeNull();
  });

  it("is backed by the not-self CHECK", async () => {
    const host = await seedHost();
    const plan = await seedPlan(host);
    const batch = await seedBatch(host, plan.id, -30);
    await expect(
      prisma.class.update({
        where: { id: batch.id },
        data: { sharedRecordingsFromId: batch.id },
      }),
    ).rejects.toThrow(/class_shared_recordings_not_self/);
  });

  it("leaves one of two concurrent sets, each applied whole", async () => {
    const host = await seedHost();
    const owner = {
      id: host.userId,
      role: "USER",
      expertProfileId: host.expertProfileId,
    };
    const plan = await seedPlan(host);
    const first = await seedBatch(host, plan.id, -30);
    const second = await seedBatch(host, plan.id, -20);
    const target = await seedBatch(host, plan.id, 5);

    const results = await Promise.all(
      [first.id, second.id].map((sourceId) =>
        setRecordingSource("class", target.id, sourceId, owner, new Date()),
      ),
    );

    expect(results.map((r) => r.sourceId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect([first.id, second.id]).toContain(await pinOf(target.id));
  });
});

describe("loadRecordingSource", () => {
  it("tells apart two batches of the same start minute by their live learner seats", async () => {
    const host = await seedHost();
    const owner = {
      id: host.userId,
      role: "USER",
      expertProfileId: host.expertProfileId,
    };
    const plan = await seedPlan(host);
    const sameMinute = new Date(Date.now() - 30 * DAY_MS);
    sameMinute.setUTCSeconds(0, 0);
    const busy = await seedBatch(host, plan.id, -30, sameMinute);
    const quiet = await seedBatch(host, plan.id, -30, sameMinute);
    const target = await seedBatch(host, plan.id, 5);
    const seat = async (
      appointmentId: string,
      status: "CONFIRMED" | "HELD" | "CANCELLED",
    ) =>
      prisma.appointmentParticipant.create({
        data: {
          appointmentId,
          userId: (await seedLearner()).userId,
          role: "LEARNER",
          status,
        },
      });
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: busy.appointmentId,
        userId: host.userId,
        role: "EXPERT",
        status: "CONFIRMED",
      },
    });
    await seat(busy.appointmentId, "CONFIRMED");
    await seat(busy.appointmentId, "HELD");
    await seat(busy.appointmentId, "CANCELLED");
    await seat(quiet.appointmentId, "CONFIRMED");

    const view = await loadRecordingSource(
      "class",
      target.id,
      owner,
      new Date(),
    );
    const shown = Object.fromEntries(
      (view?.options ?? []).map((o) => [o.id, recordingSourceOptionLabel(o)]),
    );
    expect(shown[busy.id]).toMatch(/ · no recordings yet · 2 learners$/);
    expect(shown[quiet.id]).toMatch(/ · no recordings yet · 1 learner$/);
  });
});
