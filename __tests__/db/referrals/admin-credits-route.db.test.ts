/** Goodwill referral credits issued and listed from the back office, on real Postgres. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";

import { GET, POST } from "../../../app/api/admin/referrals/credits/route";
import prisma from "../../../lib/prisma";
import { REFERRAL_CREDIT_MAX_PAISE } from "../../../lib/referrals/credit-limit";
import { raceBehindLock, seedUser, settledValues } from "../seed";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";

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

const AMOUNT = 25_000;
const route = { params: Promise.resolve({}) };

const issue = (userId: string, idempotencyKey: string, amountPaise = AMOUNT) =>
  POST(post({ userId, amountPaise, idempotencyKey }), route);

/** Every credit of the user, with the journal each one posted. */
async function booksOf(userId: string): Promise<{
  credits: Record<string, unknown>[];
  journals: {
    entries: {
      direction: string;
      amountPaise: number;
      account: { kind: string };
    }[];
  }[];
}> {
  const credits = await prisma.referralCredit.findMany({ where: { userId } });
  const journals = await prisma.ledgerTransaction.findMany({
    where: {
      idempotencyKey: { in: credits.map((c) => `referral-issue:${c.id}`) },
    },
    include: { entries: { include: { account: true } } },
  });
  // Through JSON: the client's per-row inspect symbol never compares equal.
  return JSON.parse(JSON.stringify({ credits, journals }));
}

describe("issuing a referral credit", () => {
  it("writes a spendable credit, its balanced journal and one audit row", async () => {
    const admin = await signInAs("ADMIN");
    const { userId } = await seedUser();

    const res = await issue(userId, randomUUID());

    expect(res.status).toBe(201);
    const { credits, journals } = await booksOf(userId);
    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({
      amountPaise: AMOUNT,
      usedAmountPaise: 0,
      remainingAmountPaise: AMOUNT,
      state: "VESTED",
      vestedAt: expect.any(String),
      source: "COMPENSATION",
      issuedBy: admin,
      reason: "database tier decision",
    });
    expect(journals).toHaveLength(1);
    expect(
      journals[0].entries
        .map((e) => [e.direction, e.account.kind, e.amountPaise])
        .sort(),
    ).toEqual([
      ["CREDIT", "REFERRAL_CREDIT_LIABILITY", AMOUNT],
      ["DEBIT", "PLATFORM_PROMO", AMOUNT],
    ]);
    expect(
      await prisma.opsActionLog.count({
        where: { actorUserId: admin, action: "referrals.credit.issue" },
      }),
    ).toBe(1);
  });

  it("issues once when the same request arrives twice at the same time", async () => {
    await signInAs("ADMIN");
    const { userId } = await seedUser();
    const key = randomUUID();

    // Both have looked for the key before either insert can finish.
    const userRow = Prisma.sql`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const { fulfilled } = settledValues(
      await raceBehindLock(userRow, [
        () => issue(userId, key),
        () => issue(userId, key),
      ]),
    );

    expect(fulfilled.map((r) => r.status).sort()).toEqual([200, 201]);
    const { credits, journals } = await booksOf(userId);
    expect(credits).toHaveLength(1);
    expect(journals).toHaveLength(1);
  });

  it("refuses a reused key with another amount, staff, and a past expiry, writing nothing", async () => {
    const admin = await signInAs("ADMIN");
    const { userId } = await seedUser();
    const key = randomUUID();
    await issue(userId, key);
    const before = await booksOf(userId);

    expect((await issue(userId, key, AMOUNT + 1)).status).toBe(409);
    const expired = await POST(
      post({
        userId,
        amountPaise: AMOUNT,
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
      route,
    );
    expect(expired.status).toBe(400);
    await signInAs("STAFF");
    expect((await issue(userId, randomUUID())).status).toBe(403);

    expect(await booksOf(userId)).toEqual(before);
    expect(
      await prisma.opsActionLog.count({ where: { actorUserId: admin } }),
    ).toBe(1);
  });
});

describe("the most one credit may be", () => {
  it("goes at the limit; one paisa more is refused in plain words, writing nothing", async () => {
    const admin = await signInAs("ADMIN");
    const { userId } = await seedUser();

    const refused = await issue(
      userId,
      randomUUID(),
      REFERRAL_CREDIT_MAX_PAISE + 1,
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "One credit can be ₹10,000 at most.",
    });
    expect((await booksOf(userId)).credits).toEqual([]);
    expect(
      await prisma.opsActionLog.count({ where: { actorUserId: admin } }),
    ).toBe(0);

    expect(
      (await issue(userId, randomUUID(), REFERRAL_CREDIT_MAX_PAISE)).status,
    ).toBe(201);
  });

  it("asks an admin who signed in a while ago to sign in again, giving nothing", async () => {
    await signInAs("ADMIN");
    const { userId } = await seedUser();
    signedIn.current!.signedInAt = new Date(Date.now() - 16 * 60_000);

    const res = await issue(userId, randomUUID());

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    expect((await booksOf(userId)).credits).toEqual([]);
  });
});

describe("listing referral credits", () => {
  it("finds each credit by its derived status and by its owner's referral code", async () => {
    const { userId } = await seedUser();
    const code = `DB${randomUUID().slice(0, 8).toUpperCase()}`;
    await prisma.referralCode.create({ data: { userId, code } });
    const past = new Date(Date.now() - 86_400_000);
    const credit = async (
      data: Partial<Prisma.ReferralCreditUncheckedCreateInput>,
    ) =>
      (
        await prisma.referralCredit.create({
          data: {
            userId,
            amountPaise: BigInt(AMOUNT),
            remainingAmountPaise: BigInt(AMOUNT),
            source: "MANUAL",
            ...data,
          },
        })
      ).id;
    const ids = {
      ACTIVE: await credit({}),
      PENDING: await credit({ state: "PENDING" }),
      EXHAUSTED: await credit({
        usedAmountPaise: BigInt(AMOUNT),
        remainingAmountPaise: BigInt(0),
      }),
      EXPIRED: await credit({ expiresAt: past }),
      REVERSED: await credit({ reversedAt: past }),
    };
    await signInAs("STAFF");
    const list = async (query: string) => {
      const res = await GET(new NextRequest(`http://localhost/x?${query}`));
      expect(res.status).toBe(200);
      const body: { data: { id: string }[] } = await res.json();
      return body.data.map((row) => row.id);
    };

    for (const [status, id] of Object.entries(ids)) {
      expect(await list(`userId=${userId}&status=${status}`)).toEqual([id]);
    }
    const byCode = await list(`q=${code.toLowerCase()}`);
    expect(byCode.sort()).toEqual(Object.values(ids).sort());
  });
});
