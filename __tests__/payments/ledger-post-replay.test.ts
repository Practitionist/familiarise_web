/**
 * @vitest-environment node
 */

// Invariant: a replay on a posted key is a no-op only when its per-account totals, kind and
// linked references equal the stored journal; any other replay throws LedgerReplayConflictError,
// reported once per key. A retryable write conflict is not an unexpected fault.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@/lib/observability/report", () => ({
  noteReportedFault: vi.fn(),
  reportSentryError: vi.fn(() => "evt-conflict"),
  reportSentryMessage: vi.fn(),
}));

import { reportSentryError } from "@/lib/observability/report";
import {
  ledgerAccountId,
  LedgerReplayConflictError,
  postLedgerTxn,
  type PostLedgerTxnInput,
} from "@/lib/payments/ledger/post";
import type { PrismaLike } from "@/lib/prisma";

const expert = {
  kind: "EXPERT_PAYABLE" as const,
  expertProfileId: "cp_1",
};
const otherExpert = {
  kind: "EXPERT_PAYABLE" as const,
  expertProfileId: "cp_2",
};
const fee = { kind: "PLATFORM_FEE" as const };
const cash = { kind: "CASH" as const };

/** The journal stored under `refund:abc`: Dr expert ₹800 + Dr fee ₹200 / Cr cash ₹1,000. */
function storedRow(over: Record<string, unknown> = {}) {
  return {
    id: "ltxn_stored",
    kind: "REFUND",
    paymentId: "pay_abc",
    invoiceId: null,
    payoutId: null,
    entries: [
      {
        accountId: ledgerAccountId(expert),
        direction: "DEBIT",
        amountPaise: BigInt(80_000),
      },
      {
        accountId: ledgerAccountId(fee),
        direction: "DEBIT",
        amountPaise: BigInt(20_000),
      },
      {
        accountId: ledgerAccountId(cash),
        direction: "CREDIT",
        amountPaise: BigInt(100_000),
      },
    ],
    ...over,
  };
}

function refundInput(
  over: Partial<PostLedgerTxnInput> = {},
): PostLedgerTxnInput {
  return {
    idempotencyKey: "refund:abc",
    kind: "REFUND",
    paymentId: "pay_abc",
    description: "Refund on pay_abc",
    postings: [
      { account: expert, direction: "DEBIT", amountPaise: 80_000 },
      { account: fee, direction: "DEBIT", amountPaise: 20_000 },
      { account: cash, direction: "CREDIT", amountPaise: 100_000 },
    ],
    ...over,
  };
}

function dbWith(over: {
  findUnique?: Mock;
  create?: Mock;
}): PrismaLike & { create: Mock } {
  const create =
    over.create ??
    vi.fn(async function () {
      return { id: "ltxn_new" };
    });
  return {
    ledgerAccount: {
      createMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    ledgerTransaction: {
      findUnique: over.findUnique ?? vi.fn(async () => storedRow()),
      create,
    },
    create,
  } as unknown as PrismaLike & { create: Mock };
}

const conflictReports = () =>
  vi
    .mocked(reportSentryError, { deep: true })
    .mock.calls.filter(([error]) => error instanceof LedgerReplayConflictError);

const swapped = [
  { account: expert, direction: "CREDIT" as const, amountPaise: 80_000 },
  { account: fee, direction: "CREDIT" as const, amountPaise: 20_000 },
  { account: cash, direction: "DEBIT" as const, amountPaise: 100_000 },
];
const shifted = [
  { account: expert, direction: "DEBIT" as const, amountPaise: 70_000 },
  { account: fee, direction: "DEBIT" as const, amountPaise: 30_000 },
  { account: cash, direction: "CREDIT" as const, amountPaise: 100_000 },
];

beforeEach(() => vi.clearAllMocks());

it("an identical replay in a different posting order, with a line split in two, is a quiet no-op", async () => {
  const db = dbWith({});

  const result = await postLedgerTxn(
    db,
    refundInput({
      postings: [
        { account: cash, direction: "CREDIT", amountPaise: 60_000 },
        { account: fee, direction: "DEBIT", amountPaise: 20_000 },
        { account: cash, direction: "CREDIT", amountPaise: 40_000 },
        { account: expert, direction: "DEBIT", amountPaise: 80_000 },
      ],
    }),
  );

  expect(result).toEqual({ transactionId: "ltxn_stored", created: false });
  expect(db.create).not.toHaveBeenCalled();
  expect(conflictReports()).toHaveLength(0);
});

it("a replay that differs only in its description is a no-op", async () => {
  const db = dbWith({});

  const result = await postLedgerTxn(
    db,
    refundInput({ description: "Retried by the sweep" }),
  );

  expect(result).toEqual({ transactionId: "ltxn_stored", created: false });
  expect(conflictReports()).toHaveLength(0);
});

it.each<[string, Partial<PostLedgerTxnInput>]>([
  ["every direction swapped, same accounts and total", { postings: swapped }],
  [
    "paise shifted between the same accounts, same total",
    { postings: shifted },
  ],
  [
    "a different payee for the same amount",
    {
      postings: [
        { account: otherExpert, direction: "DEBIT", amountPaise: 80_000 },
        { account: fee, direction: "DEBIT", amountPaise: 20_000 },
        { account: cash, direction: "CREDIT", amountPaise: 100_000 },
      ],
    },
  ],
  ["a different kind", { kind: "INVOICE_REFUND" }],
  ["a different payment", { paymentId: "pay_other" }],
  ["an invoice the stored journal does not name", { invoiceId: "inv_1" }],
  ["a payout the stored journal does not name", { payoutId: "po_1" }],
])(
  "a replay with %s throws a typed conflict and writes nothing",
  async (_label, over) => {
    const db = dbWith({});

    const error = await postLedgerTxn(db, refundInput(over)).catch((e) => e);

    expect(error).toBeInstanceOf(LedgerReplayConflictError);
    expect(error.idempotencyKey).toBe("refund:abc");
    expect(error.stored.lines).toEqual([
      {
        accountId: ledgerAccountId(cash),
        direction: "CREDIT",
        amountPaise: 100_000,
      },
      {
        accountId: ledgerAccountId(expert),
        direction: "DEBIT",
        amountPaise: 80_000,
      },
      {
        accountId: ledgerAccountId(fee),
        direction: "DEBIT",
        amountPaise: 20_000,
      },
    ]);
    expect(db.create).not.toHaveBeenCalled();
  },
);

it("reports a conflicting key once per process however often it is replayed", async () => {
  const db = dbWith({});
  const input = refundInput({
    idempotencyKey: "refund:once",
    kind: "INVOICE_REFUND",
  });

  await expect(postLedgerTxn(db, input)).rejects.toThrow(
    LedgerReplayConflictError,
  );
  await expect(postLedgerTxn(db, input)).rejects.toThrow(
    LedgerReplayConflictError,
  );

  expect(conflictReports()).toHaveLength(1);
  expect(conflictReports()[0][1]).toMatchObject({
    level: "error",
    extra: expect.objectContaining({ idempotencyKey: "refund:once" }),
  });
});

describe("the unique race: the insert loses to a concurrent poster", () => {
  const uniqueViolation = () =>
    Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
  const raceDb = (reread: Mock, violation = uniqueViolation()) =>
    dbWith({
      findUnique: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockImplementation(reread),
      create: vi.fn().mockRejectedValue(violation),
    });

  it("on the base client returns the winner when it posted the same journal", async () => {
    const db = raceDb(vi.fn(async () => storedRow({ id: "ltxn_winner" })));

    await expect(postLedgerTxn(db, refundInput())).resolves.toEqual({
      transactionId: "ltxn_winner",
      created: false,
    });
  });

  it("on the base client throws a typed conflict when the winner posted different lines", async () => {
    const db = raceDb(vi.fn(async () => storedRow({ id: "ltxn_winner" })));

    const error = await postLedgerTxn(
      db,
      refundInput({ idempotencyKey: "refund:race", postings: shifted }),
    ).catch((e) => e);

    expect(error).toBeInstanceOf(LedgerReplayConflictError);
    expect(error.requested.lines).toContainEqual({
      accountId: ledgerAccountId(expert),
      direction: "DEBIT",
      amountPaise: 70_000,
    });
  });

  it("inside an aborted transaction the re-read fails and the original unique violation is rethrown", async () => {
    const violation = uniqueViolation();
    const db = raceDb(
      vi.fn(async () => {
        throw Object.assign(new Error("current transaction is aborted"), {
          code: "25P02",
        });
      }),
      violation,
    );

    await expect(postLedgerTxn(db, refundInput())).rejects.toBe(violation);
  });
});

it("a retryable write conflict on the insert is rethrown and reported as expected; any other failure is a fault", async () => {
  const conflict = Object.assign(new Error("could not serialize access"), {
    code: "P2034",
  });
  const broken = new Error("connection reset");
  const post = (err: Error) =>
    postLedgerTxn(
      dbWith({
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => {
          throw err;
        }),
      }),
      refundInput({ idempotencyKey: "booking:pay_1", kind: "BOOKING" }),
    );

  await expect(post(conflict)).rejects.toBe(conflict);
  await expect(post(broken)).rejects.toBe(broken);

  const reports = vi.mocked(reportSentryError, { deep: true }).mock.calls;
  expect(reports.find(([err]) => err === conflict)?.[1]).toMatchObject({
    expected: true,
  });
  expect(reports.find(([err]) => err === broken)?.[1].expected).toBeFalsy();
});
