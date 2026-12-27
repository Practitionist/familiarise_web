/** Deciding a referral held for review: release it or void it with its pending credit, on real Postgres. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import { POST } from "../../../app/api/admin/referrals/held/[referralId]/route";
import prisma from "../../../lib/prisma";
import { raceBehindLock, seedUser, settledValues } from "../seed";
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

/** A HELD referral with the referrer's PENDING reward and the referee's already vested one. */
async function seedHeld() {
  const referrer = await seedUser();
  const referee = await seedUser();
  const code = await prisma.referralCode.create({
    data: { userId: referrer.userId, code: `DB${randomUUID().slice(0, 10)}` },
  });
  const referral = await prisma.referral.create({
    data: {
      referralCodeId: code.id,
      referredUserId: referee.userId,
      status: "HELD",
      heldAt: new Date(),
      heldReason: "database tier",
    },
  });
  for (const [userId, source, state] of [
    [referrer.userId, "REFERRAL_BONUS", "PENDING"],
    [referee.userId, "REFEREE_BONUS", "VESTED"],
  ] as const) {
    await prisma.referralCredit.create({
      data: {
        userId,
        source,
        state,
        referralId: referral.id,
        amountPaise: BigInt(30_000),
        remainingAmountPaise: BigInt(30_000),
      },
    });
  }
  return referral.id;
}

const decide = (referralId: string, decision: "RELEASE" | "VOID") =>
  POST(post({ decision }), { params: Promise.resolve({ referralId }) });

async function stateOf(referralId: string) {
  const referral = await prisma.referral.findUniqueOrThrow({
    where: { id: referralId },
  });
  const credits = await prisma.referralCredit.findMany({
    where: { referralId },
    orderBy: { source: "asc" },
  });
  return {
    status: referral.status,
    released: referral.reviewReleasedAt !== null,
    voidReason: referral.voidReason,
    credits: Object.fromEntries(
      credits.map((c) => [c.source, [c.state, c.voidedAt !== null]]),
    ),
  };
}

const HELD_CREDITS = {
  REFERRAL_BONUS: ["PENDING", false],
  REFEREE_BONUS: ["VESTED", false],
};
const RELEASED = {
  status: "QUALIFYING",
  released: true,
  voidReason: null,
  credits: HELD_CREDITS,
};
const VOIDED = {
  status: "VOID",
  released: false,
  voidReason: "REVIEW_REJECTED",
  credits: { ...HELD_CREDITS, REFERRAL_BONUS: ["VOID", true] },
};

const audits = (referralId: string) =>
  prisma.opsActionLog.count({ where: { targetId: referralId } });

describe("deciding a held referral", () => {
  it("releases it back to qualifying and leaves both credits as they were", async () => {
    await signInAs("ADMIN");
    const id = await seedHeld();

    expect((await decide(id, "RELEASE")).status).toBe(200);
    expect((await decide(id, "VOID")).status).toBe(409);

    expect(await stateOf(id)).toEqual(RELEASED);
    expect(await audits(id)).toBe(1);
  });

  it("voids it with the pending credit only", async () => {
    await signInAs("ADMIN");
    const id = await seedHeld();

    expect((await decide(id, "VOID")).status).toBe(200);
    expect((await decide(id, "RELEASE")).status).toBe(409);

    expect(await stateOf(id)).toEqual(VOIDED);
  });

  it("lets only one of a racing release and void apply", async () => {
    await signInAs("ADMIN");
    const id = await seedHeld();

    const { fulfilled } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "Referral" WHERE id = ${id} FOR UPDATE`,
        [() => decide(id, "RELEASE"), () => decide(id, "VOID")],
      ),
    );

    expect(fulfilled.map((r) => r.status).sort()).toEqual([200, 409]);
    const releaseWon = fulfilled[0].status === 200;
    expect(await stateOf(id)).toEqual(releaseWon ? RELEASED : VOIDED);
    expect(await audits(id)).toBe(1);
  });

  it("is refused to staff, changing nothing", async () => {
    await signInAs("STAFF");
    const id = await seedHeld();

    expect((await decide(id, "VOID")).status).toBe(403);

    expect(await stateOf(id)).toEqual({
      ...RELEASED,
      status: "HELD",
      released: false,
    });
  });
});
