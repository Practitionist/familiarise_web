/** Granting founding-expert fee waivers under the programme's seat cap, on real Postgres. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

import {
  GET,
  POST,
} from "../../../app/api/admin/referrals/founding-waivers/route";
import { POST as changeWaiver } from "../../../app/api/admin/referrals/waivers/route";
import prisma from "../../../lib/prisma";
import { REFERRAL_CONFIG_ID } from "../../../lib/referrals/program-config";
import { seedHost } from "../booking/harness";
import { raceBehindLock, settledValues } from "../seed";
import { post, signInAs } from "../harness-operator";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

const SESSIONS = 4;
const DAYS = 45;
const DAY_MS = 86_400_000;

beforeAll(async () => {
  await prisma.referralProgramConfig.upsert({
    where: { id: REFERRAL_CONFIG_ID },
    create: { foundingWaiverSessions: SESSIONS, foundingWaiverDays: DAYS },
    update: { foundingWaiverSessions: SESSIONS, foundingWaiverDays: DAYS },
  });
});
// The tier shares one database and the programme row is a singleton.
afterAll(async () => {
  await prisma.referralProgramConfig.deleteMany();
});

const foundingCount = () =>
  prisma.expertFeeWaiver.count({ where: { reason: "FOUNDING_EXPERT" } });

/** Leaves exactly `seats` unclaimed. */
async function openSeats(seats: number) {
  const cap = (await foundingCount()) + seats;
  await prisma.referralProgramConfig.update({
    where: { id: REFERRAL_CONFIG_ID },
    data: { foundingExpertCap: cap },
  });
  return cap;
}

const grant = (expertProfileId: string) =>
  POST(post({ expertProfileId }), { params: Promise.resolve({}) });

const waiversOf = (expertProfileId: string) =>
  prisma.expertFeeWaiver.findMany({ where: { expertProfileId } });

describe("granting a founding waiver", () => {
  it("writes the configured sessions and expiry, audits it and counts the seat", async () => {
    const admin = await signInAs("ADMIN");
    const { expertProfileId } = await seedHost();
    const cap = await openSeats(2);
    const before = Date.now();

    expect((await grant(expertProfileId)).status).toBe(201);

    const [waiver, ...more] = await waiversOf(expertProfileId);
    expect(more).toEqual([]);
    expect(waiver).toMatchObject({
      reason: "FOUNDING_EXPERT",
      sessionsRemaining: SESSIONS,
      referralId: null,
    });
    expect(waiver.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + DAYS * DAY_MS,
    );
    expect(waiver.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + DAYS * DAY_MS,
    );
    expect(
      await prisma.opsActionLog.count({
        where: { actorUserId: admin, targetId: waiver.id },
      }),
    ).toBe(1);
    const listed = await (await GET()).json();
    expect(listed).toMatchObject({ cap, granted: cap - 1, remaining: 1 });
    expect(listed.data).toContainEqual(
      expect.objectContaining({
        id: waiver.id,
        expertProfile: expect.objectContaining({ id: expertProfileId }),
      }),
    );
  });

  it("refuses staff, an unverified expert and a second grant, writing nothing", async () => {
    const granted = await seedHost();
    const unverified = await seedHost();
    await prisma.expertProfile.update({
      where: { id: unverified.expertProfileId },
      data: { verificationStatus: "UNDER_REVIEW" },
    });
    await signInAs("ADMIN");
    await openSeats(5);
    await grant(granted.expertProfileId);
    const before = await foundingCount();

    expect((await grant(unverified.expertProfileId)).status).toBe(409);
    const again = await grant(granted.expertProfileId);
    expect(await again.json()).toMatchObject({
      code: "FOUNDING_WAIVER_EXISTS",
    });
    await signInAs("STAFF");
    expect((await grant(unverified.expertProfileId)).status).toBe(403);

    expect(await foundingCount()).toBe(before);
  });

  it("one that was ended keeps its seat, and the expert can't be given another", async () => {
    await signInAs("ADMIN");
    const { expertProfileId } = await seedHost();
    await openSeats(3);
    await grant(expertProfileId);
    const [waiver] = await waiversOf(expertProfileId);

    const ended = await changeWaiver(
      post({ action: "REVOKE", waiverId: waiver.id }),
      { params: Promise.resolve({}) },
    );

    expect(ended.status).toBe(200);
    expect((await waiversOf(expertProfileId))[0].sessionsRemaining).toBe(0);
    expect(await (await GET()).json()).toMatchObject({ remaining: 2 });
    expect((await grant(expertProfileId)).status).toBe(409);
  });

  it("gives the last seat to only one of two experts granted at once", async () => {
    await signInAs("ADMIN");
    const experts = [await seedHost(), await seedHost()];
    const cap = await openSeats(1);

    const { fulfilled } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "ReferralProgramConfig" WHERE id = ${REFERRAL_CONFIG_ID} FOR UPDATE`,
        experts.map((e) => () => grant(e.expertProfileId)),
      ),
    );

    expect(fulfilled.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await foundingCount()).toBe(cap);
  });
});
