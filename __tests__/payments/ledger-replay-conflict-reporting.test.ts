/**
 * @vitest-environment node
 */

// Invariant: a replay conflict on one key is one Sentry event per process, even when a caller
// re-reports the error it catches on every attempt; the gateway fee race, a sanctioned outcome,
// reports nothing at error level.

import { beforeEach, expect, it, vi } from "vitest";
let next = vi.hoisted(() => 0);
const captureException = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => `evt-${++next}`),
);
const captureMessage = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => `msg-${++next}`),
);
vi.mock("@sentry/core", () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: (...args: unknown[]) => captureMessage(...args),
}));

import { reportSentryError } from "@/lib/observability/report";
import { postGatewayFee } from "@/lib/payments/ledger/gateway-fee";
import {
  ledgerAccountId,
  postLedgerTxn,
  type PostLedgerTxnInput,
} from "@/lib/payments/ledger/post";
import type { PrismaLike } from "@/lib/prisma";

const fee = { kind: "PLATFORM_FEE" as const };
const cash = { kind: "CASH" as const };

function storedJournal(kind: string, lines: [string, string, number][]) {
  return {
    id: "ltxn_stored",
    kind,
    paymentId: null,
    invoiceId: null,
    payoutId: null,
    entries: lines.map(([accountId, direction, amountPaise]) => ({
      accountId,
      direction,
      amountPaise: BigInt(amountPaise),
    })),
  };
}

/** Every capture that names this key, exception or message. */
function capturesFor(key: string): { level: unknown }[] {
  return [...captureException.mock.calls, ...captureMessage.mock.calls]
    .map((call) => call[1] as { level?: unknown; extra?: unknown })
    .filter((context) => JSON.stringify(context?.extra ?? {}).includes(key))
    .map((context) => ({ level: context.level }));
}

beforeEach(() => {
  captureException.mockClear();
  captureMessage.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

it("a caller that re-reports the conflict on every attempt adds no event for its key", async () => {
  const key = "booking:pay_reported";
  const db = {
    ledgerAccount: { createMany: vi.fn() },
    ledgerTransaction: {
      findUnique: vi.fn(async () =>
        storedJournal("BOOKING", [
          [ledgerAccountId(cash), "DEBIT", 1_000],
          [ledgerAccountId(fee), "CREDIT", 1_000],
        ]),
      ),
      create: vi.fn(),
    },
  } as unknown as PrismaLike;
  const conflicting: PostLedgerTxnInput = {
    idempotencyKey: key,
    kind: "BOOKING",
    postings: [
      { account: cash, direction: "DEBIT", amountPaise: 900 },
      { account: fee, direction: "CREDIT", amountPaise: 900 },
    ],
  };
  // The shape of the booking and clawback writers: report as fatal, then rethrow.
  const attempt = async () => {
    try {
      await postLedgerTxn(db, conflicting);
    } catch (e) {
      reportSentryError(e, { subsystem: "payments", level: "fatal" });
      throw e;
    }
  };

  await expect(attempt()).rejects.toThrow(/differs from the posted journal/);
  await expect(attempt()).rejects.toThrow(/differs from the posted journal/);

  expect(
    captureException.mock.calls.length + captureMessage.mock.calls.length,
  ).toBe(1);
  expect(capturesFor(key)).toHaveLength(1);
});

it("the gateway fee insert race reports nothing at error level", async () => {
  const key = "gatewayfee:pay_quiet";
  const create = vi
    .fn()
    .mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
  const winner = storedJournal("GATEWAY_FEE", [
    [ledgerAccountId({ kind: "GATEWAY_FEE" }), "DEBIT", 2_000],
    [ledgerAccountId({ kind: "GST_INPUT_CREDIT" }), "DEBIT", 360],
    [ledgerAccountId({ kind: "GATEWAY_CLEARING" }), "CREDIT", 2_360],
  ]);
  const db = {
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    ledgerTransaction: {
      findUnique: vi.fn(async () =>
        create.mock.calls.length > 0 ? winner : null,
      ),
      create,
    },
  } as unknown as PrismaLike;

  await expect(
    postGatewayFee(db, {
      gatewayPaymentId: "pay_quiet",
      feePaise: 4_720,
      taxPaise: 720,
    }),
  ).resolves.toEqual({ created: false, bookedFeePaise: 2_360 });

  const loud = capturesFor(key).filter(
    ({ level }) =>
      level === undefined || level === "error" || level === "fatal",
  );
  expect(loud).toEqual([]);
});
