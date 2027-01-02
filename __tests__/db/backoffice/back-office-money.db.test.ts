/**
 * Small truths of the back office's money screens on real Postgres: what a wrong id, a filter, a search and a sum
 * answer, which captures wait for a person, and what two edits of one discount code do.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { signedIn } from "../harness-signed-in";
import "../harness-operator-doors";
import { PATCH as editCode } from "../../../app/api/admin/discount-codes/[codeId]/route";
import { GET as orgPayouts } from "../../../app/api/admin/org-payouts/route";
import { readOpsLog } from "../../../lib/backoffice/ops-log-read";
import { paymentSearch } from "../../../lib/backoffice/money-search";
import { withOpsAction } from "../../../lib/backoffice/ops-action-log";
import prisma from "../../../lib/prisma";
import {
  frozenWalletAccountIds,
  isWalletFrozen,
} from "../../../lib/payments/wallet-freeze";
import { backlogQueueItems } from "../booking/harness-backlog";
import { seedUser } from "../seed";

beforeEach(async () => {
  const { userId } = await seedUser("ADMIN");
  signedIn.current = { id: userId, role: "ADMIN" };
});
const send = (body: object, method = "POST") =>
  new NextRequest("http://localhost/x", {
    method,
    body: JSON.stringify({ reason: "checked by hand", ...body }),
  });

async function payment(data: object = {}) {
  const { userId } = await seedUser();
  return prisma.payment.create({
    data: {
      amountPaise: 118_000,
      originalAmountPaise: 118_000,
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt: new Date(),
      legs: { create: { source: "CARD", amountPaise: 118_000 } },
      userId,
      ...data,
    },
    select: { id: true, gatewayPaymentId: true },
  });
}
const refund = (
  paymentId: string,
  amountPaise: number,
  status: "SUCCEEDED" | "PENDING" = "SUCCEEDED",
) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise,
      status,
      refundId: `rfnd_${randomUUID().slice(0, 14)}`,
      paymentGateway: "RAZORPAY",
    },
  });

it("a wrong id in the body of an audited action is the caller's mistake, and writes no audit row", async () => {
  const door = withOpsAction(
    "payments.manage",
    "test.door",
    {},
    {
      mode: "tx",
      run: async (tx, { params }) => {
        await tx.payment.findUnique({ where: { id: params.id } });
        return { target: { kind: "Payment", id: "x" }, response: {} };
      },
    },
  );
  const answer = await door(send({}), {
    params: Promise.resolve({ id: "not-an-id" }),
  });
  expect(answer.status).toBe(400);
  expect(await answer.json()).toMatchObject({ code: "INVALID_ID" });
  expect(
    await prisma.opsActionLog.count({
      where: { actorUserId: signedIn.current?.id },
    }),
  ).toBe(0);
});

it("the organisation payouts list keeps the status it is asked for beside its other filters", async () => {
  const org = await prisma.organization.create({
    data: { name: "Payout org", slug: `payout-${randomUUID()}` },
  });
  await prisma.organizationPayout.create({
    data: {
      organizationId: org.id,
      amountPaise: 100_000,
      grossRevenuePaise: 100_000,
      platformFeePaise: 0,
      netPayoutPaise: 100_000,
      status: "PENDING",
      platformApprovalRequiredAt: new Date(),
      paymentGateway: "RAZORPAY",
      periodStart: new Date("2026-11-01T00:00:00Z"),
      periodEnd: new Date("2026-11-30T00:00:00Z"),
      idempotencyKey: randomUUID(),
    },
  });
  const listed = async (query: string) => {
    const res = await orgPayouts(
      new NextRequest(`http://localhost/x?orgId=${org.id}&${query}`),
    );
    expect(res.status).toBe(200);
    return (await res.json()).pagination.total;
  };
  expect(await listed("waitingFor=us")).toBe(1);
  expect(await listed("waitingFor=us&status=COMPLETED")).toBe(0);
});

it("a gateway id is found whatever the case of its prefix", async () => {
  const gatewayPaymentId = `pay_${randomUUID().slice(0, 14)}`;
  const { id } = await payment({ gatewayPaymentId });
  const { where, partial } = paymentSearch(
    ` ${gatewayPaymentId.replace("pay_", "PAY_")} `,
  );
  // Matched whole on its unique column, not by a scan for a fragment.
  expect(partial).toBe(false);
  expect(
    await prisma.payment.findMany({ where, select: { id: true } }),
  ).toEqual([{ id }]);
});

it("a freeze and its end in one millisecond read the same in the list and at checkout", async () => {
  const at = new Date();
  const [frozen, free] = [randomUUID(), randomUUID()];
  const event = (account: string, category: string) =>
    prisma.systemEvent.create({
      data: {
        category,
        severity: "INFO",
        message: category,
        correlationId: `wallet-freeze:${account}`,
        createdAt: at,
      },
    });
  // The heap order is the opposite of the truth for one of them, whichever way a plain sort breaks the tie.
  await event(frozen, "WALLET_UNFREEZE");
  await event(frozen, "WALLET_FREEZE");
  await event(free, "WALLET_FREEZE");
  await event(free, "WALLET_UNFREEZE");
  const listed = await frozenWalletAccountIds(prisma);
  expect(listed).toContain(frozen);
  expect(listed).not.toContain(free);
  expect(await isWalletFrozen(prisma, frozen)).toBe(true);
  expect(await isWalletFrozen(prisma, free)).toBe(false);
});

it("staff refunds add up to what they moved, a session decided twice counting once", async () => {
  const { userId } = await seedUser("STAFF");
  const session = randomUUID();
  const row = (action: string, targetId: string, after: object) =>
    prisma.opsActionLog.create({
      data: {
        actorUserId: userId,
        actorRole: "STAFF",
        surface: "supportRefunds.executeBounded",
        action,
        targetKind: "Payment",
        targetId,
        reason: "checked by hand",
        after,
      },
    });
  await row("support.refund.review", randomUUID(), {
    reservedPaise: 0,
    movedPaise: 50_000,
  });
  await row("session.set-outcome", session, { reservedPaise: 20_000 });
  await row("session.confirm-outcome", session, { reservedPaise: 30_000 });
  const read = (preset?: "staff-refunds") =>
    readOpsLog({
      viewer: { userId, role: "STAFF" },
      filters: { preset },
      page: 1,
    });
  expect(await read("staff-refunds")).toMatchObject({
    total: 3,
    refundPaise: 80_000,
  });
  expect((await read()).refundPaise).toBeNull();
});

describe("captures of which only part went back", () => {
  const listed = async (id: string) =>
    (await backlogQueueItems("partlyReturned")).find((item) => item.id === id);

  it.each([
    ["left to a person", "REQUIRES_MANUAL_RECOVERY: no expert"],
    ["whose own refund gave up", "Auto-refund stuck: no booking"],
  ])("one %s waits until the rest went back too", async (_, description) => {
    const { id } = await payment({ description });
    expect(await listed(id)).toBeUndefined();
    await refund(id, 18_000);
    expect(await listed(id)).toMatchObject({
      state: "₹180.00 of ₹1,180.00 went back, no booking",
    });
    await refund(id, 100_000);
    expect(await listed(id)).toBeUndefined();
  });

  it("says so when that part is still on its way at Razorpay", async () => {
    const { id } = await payment({
      description: "REQUIRES_MANUAL_RECOVERY: no expert",
    });
    await refund(id, 18_000, "PENDING");
    expect(await listed(id)).toMatchObject({
      state: "₹180.00 of ₹1,180.00 went back or is on its way, no booking",
    });
  });

  it("one paid above the price still waits for its surplus after the price went back", async () => {
    const { id } = await payment({
      description:
        "REQUIRES_MANUAL_RECOVERY: Over-capture surplus of 2000p on order_1",
    });
    await refund(id, 118_000);
    expect(await listed(id)).toBeDefined();
  });

  it("a booking that was paid and partly refunded as agreed is not one of them", async () => {
    const { id } = await payment({ description: "Career coaching" });
    await refund(id, 18_000);
    expect(await listed(id)).toBeUndefined();
  });
});

it("two admins who change one field of a code from the same screen don't undo each other", async () => {
  const { id } = await prisma.discountCode.create({
    data: {
      code: `T${randomUUID().slice(0, 8).toUpperCase()}`,
      description: "Launch",
      discountType: "PERCENTAGE",
      percentBps: 1_000,
      maxUses: 10,
    },
  });
  const edit = (body: object) =>
    editCode(send(body, "PATCH"), { params: Promise.resolve({ codeId: id }) });
  expect((await edit({ maxUses: 20, seen: { maxUses: 10 } })).status).toBe(200);
  const second = await edit({ maxUses: 15, seen: { maxUses: 10 } });
  expect(second.status).toBe(409);
  expect(await second.json()).toMatchObject({ code: "CODE_CHANGED" });
  // Another field is nobody's conflict.
  expect(
    (await edit({ description: "Autumn", seen: { description: "Launch" } }))
      .status,
  ).toBe(200);
  expect(
    await prisma.discountCode.findUniqueOrThrow({
      where: { id },
      select: { maxUses: true, description: true },
    }),
  ).toEqual({ maxUses: 20, description: "Autumn" });
});
