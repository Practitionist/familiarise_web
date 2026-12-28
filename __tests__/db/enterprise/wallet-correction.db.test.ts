/**
 * An admin's correction of an organisation's wallet, on real Postgres: money added or taken once however often it is
 * sent, never below zero, with the books and one trail behind it, and nobody but an admin with a fresh sign-in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";
import { raceBehindLock, settledValues } from "../seed";
import { seedSponsorOrg } from "./harness-sponsor";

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
vi.mock("next/headers.js", () => ({ headers: async () => new Headers() }));
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);

import { POST } from "../../../app/api/admin/billing-accounts/[billingAccountId]/wallet-adjustment/route";

const START = 100_000;
let account: string;
let admin: string;

beforeEach(async () => {
  account = (await seedSponsorOrg()).billingAccountId;
  await prisma.billingAccount.update({
    where: { id: account },
    data: { fundingSource: "WALLET", walletBalancePaise: BigInt(START) },
  });
  admin = await signInAs("ADMIN");
});

async function correct(amountPaise: number, idempotencyKey = randomUUID()) {
  const res = await POST(post({ amountPaise, idempotencyKey }), {
    params: Promise.resolve({ billingAccountId: account }),
  });
  const body = (await res.json()) as {
    status?: string;
    code?: string;
    balanceAfterPaise?: number;
  };
  return { status: res.status, body };
}
const balance = async () =>
  Number(
    (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: account },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );
const journals = () =>
  prisma.ledgerTransaction.count({
    where: { idempotencyKey: { startsWith: `walletadj:${account}:` } },
  });
const trail = () =>
  prisma.opsActionLog.findMany({
    where: { targetId: account },
    orderBy: { createdAt: "asc" },
    select: { actorUserId: true, action: true, before: true, after: true },
  });

describe("correcting a wallet", () => {
  it("adds and takes money, answers what is in it afterwards and logs both sides", async () => {
    expect(await correct(25_000)).toMatchObject({
      status: 200,
      body: { status: "adjusted", balanceAfterPaise: 125_000 },
    });
    expect((await correct(-125_000)).body.balanceAfterPaise).toBe(0);

    expect(await balance()).toBe(0);
    expect(await journals()).toBe(2);
    expect(await trail()).toEqual([
      {
        actorUserId: admin,
        action: "wallet.adjust",
        before: { walletBalancePaise: START },
        after: {
          walletBalancePaise: 125_000,
          amountPaise: 25_000,
          replayed: false,
        },
      },
      expect.objectContaining({
        before: { walletBalancePaise: 125_000 },
        after: expect.objectContaining({ walletBalancePaise: 0 }),
      }),
    ]);
  });

  it("never takes more than is in it, and leaves nothing behind when it refuses", async () => {
    expect(await correct(-START - 1)).toMatchObject({
      status: 409,
      body: { code: "WALLET_INSUFFICIENT_FUNDS" },
    });
    expect(await balance()).toBe(START);
    expect(await journals()).toBe(0);
    expect(await trail()).toEqual([]);
  });

  it("sent twice, one after the other or at once, is done once", async () => {
    const key = randomUUID();
    await correct(25_000, key);
    expect(await correct(25_000, key)).toMatchObject({
      status: 200,
      body: { status: "replayed", balanceAfterPaise: 125_000 },
    });

    const again = randomUUID();
    const { fulfilled } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "BillingAccount" WHERE id = ${account} FOR UPDATE`,
        [() => correct(-10_000, again), () => correct(-10_000, again)],
      ),
    );
    expect(fulfilled.map((r) => r.body.status).sort()).toEqual([
      "adjusted",
      "replayed",
    ]);
    expect(await balance()).toBe(115_000);
    expect(await journals()).toBe(2);
  });

  it("is refused to staff, and to an admin who signed in a while ago", async () => {
    await signInAs("STAFF");
    expect((await correct(25_000)).status).toBe(403);
    await signInAs("ADMIN");
    signedIn.current!.signedInAt = new Date(Date.now() - 16 * 60_000);
    expect((await correct(25_000)).body.code).toBe("REAUTH_REQUIRED");
    expect(await balance()).toBe(START);
  });
});
