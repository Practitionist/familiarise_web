/**
 * Settlement reconciliation on real Postgres: report lines are stored once, a
 * settlement journal is posted only when its stored lines add up to the
 * settlement entity's amount, and a line left unresolved is matched again in
 * place. A parked capture refunded in full leaves only the gateway's fee
 * spent, and its payment and refund lines match the parked rows. The gateway
 * is a fake report keyed by IST day.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";

/** Report pages by `YYYY-M-D`, and settlement entity amounts by id. */
const mockPagesByDay = vi.hoisted(() => new Map<string, unknown[]>());
const mockSettlements = vi.hoisted(() => new Map<string, number>());
vi.mock("../../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  getRazorpayClient: () => ({
    settlements: {
      reports: async (q: { year: number; month: number; day: number }) => ({
        items: mockPagesByDay.get(`${q.year}-${q.month}-${q.day}`) ?? [],
      }),
      fetch: async (id: string) => {
        const amount = mockSettlements.get(id);
        if (amount === undefined) throw new Error("unknown settlement");
        return { id, entity: "settlement", amount };
      },
    },
  }),
  withRazorpaySdkTimeout: (_op: string, fn: () => Promise<unknown>) => fn(),
}));

import { runReconcileGatewaySettlements } from "../../../jobs/reconcile/reconcile-gateway-settlements";
import { postGatewayFee } from "../../../lib/payments/ledger/gateway-fee";
import { openGatewayReceivable } from "../../../lib/payments/ledger/gateway-receivable";
import { parkUnappliedCapture } from "../../../lib/payments/webhooks/unapplied-capture";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";

// 2026-10-20 08:00 IST; the report day under test is 2026-10-19 IST.
const NOW = new Date("2026-10-20T02:30:00Z");
const DAY = "2026-10-19";
const SETTLED_AT = Math.floor(Date.parse(`${DAY}T10:00:00+05:30`) / 1000);
const run = () =>
  runReconcileGatewaySettlements(Date.now(), NOW, { date: DAY });

const transfer = (settlementId: string, creditPaise: number) => ({
  entity_id: `trf_dbtier_${randomUUID()}`,
  type: "transfer",
  amount: creditPaise,
  credit: creditPaise,
  debit: 0,
  settlement_id: settlementId,
  settled_at: SETTLED_AT,
});

const journalOf = (settlementId: string) =>
  prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey: `settlement:${settlementId}` },
    select: {
      kind: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });

beforeEach(() => {
  mockPagesByDay.clear();
  mockSettlements.clear();
});

it("posts a settlement journal only when its stored lines add up to the settlement amount", async () => {
  const whole = `setl_dbtier_${randomUUID()}`;
  const partial = `setl_dbtier_${randomUUID()}`;
  const first = transfer(partial, 60_000);
  mockPagesByDay.set("2026-10-19", [
    transfer(whole, 30_000),
    transfer(whole, 20_000),
    first,
    // Rejected one at a time: a fractional amount and an empty type.
    { ...transfer(whole, 1), amount: 10.5 },
    { ...transfer(whole, 1), type: "" },
  ]);
  mockSettlements.set(whole, 50_000);
  mockSettlements.set(partial, 100_000);

  const held = await run();

  expect(held).toMatchObject({ inserted: 3, rejectedRows: 2 });
  expect(held.settlementsHeld).toBeGreaterThanOrEqual(1);
  expect(await journalOf(partial)).toBeNull();
  const posted = await journalOf(whole);
  expect(posted?.kind).toBe("GATEWAY_SETTLEMENT");
  expect(
    posted?.entries
      .map((e) => [e.direction, e.account.kind, Number(e.amountPaise)])
      .sort(),
  ).toEqual([
    ["CREDIT", "GATEWAY_CLEARING", 50_000],
    ["DEBIT", "CASH", 50_000],
  ]);

  // The same day read again with the missing line: stored once, booked once.
  mockPagesByDay.set("2026-10-19", [first, transfer(partial, 40_000)]);
  const booked = await run();
  await run();

  expect(booked.inserted).toBe(1);
  const late = await journalOf(partial);
  expect(late?.entries.map((e) => Number(e.amountPaise))).toEqual([
    100_000, 100_000,
  ]);
  expect(
    await prisma.gatewaySettlementLine.count({
      where: { settlementId: partial },
    }),
  ).toBe(2);
});

it("matches an unresolved refund line again, in place, once the refund is on the books", async () => {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 50_000 },
    },
  );
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  mockPagesByDay.set("2026-10-19", [
    {
      entity_id: gatewayRefundId,
      type: "refund",
      amount: 20_000,
      debit: 20_000,
      credit: 0,
      settlement_id: `setl_dbtier_${randomUUID()}`,
      settled_at: SETTLED_AT,
    },
  ]);
  const line = () =>
    prisma.gatewaySettlementLine.findFirstOrThrow({
      where: { entityId: gatewayRefundId, type: "refund" },
      select: { id: true, status: true, matchedKind: true, matchedId: true },
    });

  await run();
  const before = await line();
  expect(before).toMatchObject({ status: "UNMATCHED", matchedId: null });

  const refund = await prisma.refund.create({
    data: {
      paymentId: booking.payment!.id,
      amountPaise: BigInt(20_000),
      status: "SUCCEEDED",
      refundId: gatewayRefundId,
      paymentGateway: "RAZORPAY",
    },
  });
  const rerun = await run();

  expect(rerun.rematched).toBeGreaterThanOrEqual(1);
  expect(await line()).toEqual({
    id: before.id,
    status: "MATCHED",
    matchedKind: "REFUND",
    matchedId: refund.id,
  });
});

it("books the fee of an instant refund once, from the report's refund line", async () => {
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  mockPagesByDay.set("2026-10-19", [
    {
      entity_id: gatewayRefundId,
      type: "refund",
      amount: 100_000,
      fee: 826,
      tax: 126,
      debit: 100_826,
      credit: 0,
      settlement_id: `setl_dbtier_${randomUUID()}`,
      settled_at: SETTLED_AT,
    },
  ]);
  await run();
  await run();
  const booked = await prisma.ledgerTransaction.findUniqueOrThrow({
    where: { idempotencyKey: `gatewayfee:${gatewayRefundId}` },
    select: {
      entries: {
        select: { amountPaise: true, account: { select: { kind: true } } },
      },
    },
  });
  expect(
    Object.fromEntries(
      booked.entries.map((e) => [e.account.kind, Number(e.amountPaise)]),
    ),
  ).toEqual({ GATEWAY_FEE: 700, GST_INPUT_CREDIT: 126, GATEWAY_CLEARING: 826 });
});

describe("the capture fee: the first booking stands and the report line flags a difference", () => {
  const CAPTURED_PAISE = 100_000;

  /** A captured payment the report's payment line matches by gateway id and amount. */
  async function capturedPayment(): Promise<string> {
    const buyer = await seedLearner();
    const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
    await prisma.payment.create({
      data: {
        amountPaise: BigInt(CAPTURED_PAISE),
        originalAmountPaise: BigInt(CAPTURED_PAISE),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        clientIdempotencyKey: randomUUID(),
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        gatewayPaymentId,
        userId: buyer.userId,
        legs: {
          create: { source: "CARD", amountPaise: BigInt(CAPTURED_PAISE) },
        },
      },
    });
    return gatewayPaymentId;
  }

  const paymentLine = (gatewayPaymentId: string, fee: number, tax: number) => ({
    entity_id: gatewayPaymentId,
    type: "payment",
    amount: CAPTURED_PAISE,
    fee,
    tax,
    credit: CAPTURED_PAISE - fee,
    debit: 0,
    settlement_id: `setl_dbtier_${randomUUID()}`,
    settled_at: SETTLED_AT,
  });

  async function feeJournals(gatewayPaymentId: string) {
    const rows = await prisma.ledgerTransaction.findMany({
      where: { idempotencyKey: `gatewayfee:${gatewayPaymentId}` },
      select: {
        entries: {
          select: {
            direction: true,
            amountPaise: true,
            account: { select: { kind: true } },
          },
        },
      },
    });
    return rows.map((row) =>
      row.entries
        .map((e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`)
        .sort(),
    );
  }

  const lineStatus = async (gatewayPaymentId: string) =>
    (
      await prisma.gatewaySettlementLine.findFirstOrThrow({
        where: { entityId: gatewayPaymentId, type: "payment" },
        select: { status: true },
      })
    ).status;

  it("webhook first, report differs: the webhook's booking stands and the line is FEE_MISMATCH", async () => {
    const pay = await capturedPayment();
    await postGatewayFee(prisma, {
      gatewayPaymentId: pay,
      feePaise: 2_360,
      taxPaise: 360,
    });
    mockPagesByDay.set(DAY, [paymentLine(pay, 4_720, 720)]);

    const result = await run();

    expect(result.feesPosted).toBe(0);
    expect(await lineStatus(pay)).toBe("FEE_MISMATCH");
    expect(await feeJournals(pay)).toEqual([
      [
        "CREDIT GATEWAY_CLEARING 2360",
        "DEBIT GATEWAY_FEE 2000",
        "DEBIT GST_INPUT_CREDIT 360",
      ],
    ]);
  });

  it("report first, webhook differs: the report's booking stands and the webhook posts nothing", async () => {
    const pay = await capturedPayment();
    mockPagesByDay.set(DAY, [paymentLine(pay, 2_360, 360)]);
    const result = await run();
    expect(result.feesPosted).toBe(1);

    const differing = await postGatewayFee(prisma, {
      gatewayPaymentId: pay,
      feePaise: 4_720,
      taxPaise: 720,
    });
    const identical = await postGatewayFee(prisma, {
      gatewayPaymentId: pay,
      feePaise: 2_360,
      taxPaise: 360,
    });

    expect(differing.created).toBe(false);
    expect(identical.created).toBe(false);
    expect(await lineStatus(pay)).toBe("MATCHED");
    expect(await feeJournals(pay)).toEqual([
      [
        "CREDIT GATEWAY_CLEARING 2360",
        "DEBIT GATEWAY_FEE 2000",
        "DEBIT GST_INPUT_CREDIT 360",
      ],
    ]);
  });
});

it("a parked ₹500 capture refunded in full leaves the gateway's ₹11.80 fee in the fee accounts and the clearing account at zero once both settlements post, and both its lines match the parked rows", async () => {
  const pay = `pay_dbtier${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  await prisma.$transaction((tx) =>
    parkUnappliedCapture(tx, {
      gatewayPaymentId: pay,
      orderId: `order_dbtier_${randomUUID()}`,
      amount: 50_000,
      currency: "INR",
      order: null,
    }),
  );
  // The capture webhook books the fee the payment entity carries.
  await postGatewayFee(prisma, {
    gatewayPaymentId: pay,
    feePaise: 1_180,
    taxPaise: 180,
  });
  await handleRefundCreated(
    gatewayRefundId,
    pay,
    50_000,
    "INR",
    "processed",
    pay,
    {},
    true,
  );
  const captureSettlement = `setl_dbtier_${randomUUID()}`;
  const refundSettlement = `setl_dbtier_${randomUUID()}`;
  mockPagesByDay.set("2026-10-19", [
    {
      entity_id: pay,
      type: "payment",
      amount: 50_000,
      fee: 1_180,
      tax: 180,
      credit: 48_820,
      debit: 0,
      settlement_id: captureSettlement,
      settled_at: SETTLED_AT,
    },
    {
      entity_id: gatewayRefundId,
      type: "refund",
      payment_id: pay,
      amount: 50_000,
      credit: 0,
      debit: 50_000,
      settlement_id: refundSettlement,
      settled_at: SETTLED_AT,
    },
  ]);
  mockSettlements.set(captureSettlement, 48_820);
  mockSettlements.set(refundSettlement, -50_000);

  await run();

  const journals = await prisma.ledgerTransaction.findMany({
    where: {
      idempotencyKey: {
        in: [
          `unapplied:${pay}`,
          `gatewayfee:${pay}`,
          `unapplied-refund:${gatewayRefundId}`,
          `settlement:${captureSettlement}`,
          `settlement:${refundSettlement}`,
        ],
      },
    },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  expect(journals).toHaveLength(5);
  const net = new Map<string, number>();
  for (const e of journals.flatMap((j) => j.entries)) {
    const signed =
      e.direction === "DEBIT" ? Number(e.amountPaise) : -Number(e.amountPaise);
    net.set(e.account.kind, (net.get(e.account.kind) ?? 0) + signed);
  }
  expect(Object.fromEntries(net)).toEqual({
    GATEWAY_CLEARING: 0,
    UNAPPLIED_RECEIPTS: 0,
    GATEWAY_FEE: 1_000,
    GST_INPUT_CREDIT: 180,
    CASH: -1_180,
  });

  const capture = await prisma.parkedCapture.findUniqueOrThrow({
    where: { gatewayPaymentId: pay },
    select: { id: true },
  });
  const parkedRefund = await prisma.parkedCaptureRefund.findUniqueOrThrow({
    where: { gatewayRefundId },
    select: { id: true },
  });
  const lines = await prisma.gatewaySettlementLine.findMany({
    where: { entityId: { in: [pay, gatewayRefundId] } },
    select: {
      entityId: true,
      status: true,
      matchedKind: true,
      matchedId: true,
    },
    orderBy: { type: "asc" },
  });
  expect(lines).toEqual([
    {
      entityId: pay,
      status: "MATCHED",
      matchedKind: "PARKED_CAPTURE",
      matchedId: capture.id,
    },
    {
      entityId: gatewayRefundId,
      status: "MATCHED",
      matchedKind: "PARKED_CAPTURE_REFUND",
      matchedId: parkedRefund.id,
    },
  ]);
});

it("reads every line of a dispute as explained: its loss, its fee, and what was taken twice or over", async () => {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 60_000 },
    },
  );
  const paymentId = booking.payment!.id;
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  await prisma.payment.update({
    where: { id: paymentId },
    data: { gatewayPaymentId },
  });
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await prisma.dispute.create({
    data: {
      paymentId,
      disputeId,
      paymentGateway: "RAZORPAY",
      amountPaise: BigInt(60_000),
      deductedAmountPaise: BigInt(60_000),
      reason: "goods_not_received",
      status: "LOST",
      fees: {
        create: [{ phase: "PRE_ARBITRATION", amountPaise: BigInt(3_540) }],
      },
    },
  });
  await prisma.$transaction((tx) =>
    openGatewayReceivable(tx, {
      ref: `${paymentId}:${disputeId}`,
      amountPaise: 20_000,
    }),
  );
  // A refund the bank had already taken back is booked only as owed by the gateway.
  const refundId = `rfnd_dbtier_${randomUUID()}`;
  await prisma.$transaction((tx) =>
    openGatewayReceivable(tx, {
      ref: `${paymentId}:${refundId}`,
      amountPaise: 10_000,
    }),
  );
  const adjustment = (amount: number) => ({
    entity_id: `adj_dbtier_${randomUUID()}`,
    type: "adjustment",
    dispute_id: disputeId,
    amount,
    debit: amount,
    credit: 0,
    settlement_id: `setl_dbtier_${randomUUID()}`,
    settled_at: SETTLED_AT,
  });
  const explained = [60_000, 3_540, 80_000, 20_000].map(adjustment);
  const unknown = adjustment(7_777);
  mockPagesByDay.set("2026-10-19", [
    ...explained,
    unknown,
    {
      entity_id: refundId,
      type: "refund",
      payment_id: gatewayPaymentId,
      amount: 10_000,
      debit: 10_000,
      credit: 0,
      settlement_id: `setl_dbtier_${randomUUID()}`,
      settled_at: SETTLED_AT,
    },
  ]);

  await run();

  const statusOf = async (entityId: string) =>
    (
      await prisma.gatewaySettlementLine.findFirstOrThrow({
        where: { entityId },
        select: { status: true },
      })
    ).status;
  for (const line of explained) {
    expect(await statusOf(line.entity_id)).toBe("MATCHED");
  }
  expect(await statusOf(refundId)).toBe("MATCHED");
  expect(await statusOf(unknown.entity_id)).toBe("AMOUNT_MISMATCH");
});
