/**
 * @vitest-environment node
 *
 * A bank-returned org payout voids the still-unrecovered part of the clawbacks
 * raised on it, so the org's next payout does not net that refund a second time.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
type Entry = {
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
};
type Txn = {
  id: string;
  idempotencyKey: string;
  kind: string;
  payoutId: string | null;
  entries: Entry[];
};
type KeyFilter = { in?: string[]; startsWith?: string };
type EntryWhere = {
  accountId: string;
  direction?: string;
  transaction?: { OR: { idempotencyKey: KeyFilter }[] };
};

const ledger: Txn[] = vi.hoisted(() => []);
const keyMatches = vi.hoisted(
  () => (key: string, f: KeyFilter) =>
    (!f.in || f.in.includes(key)) &&
    (!f.startsWith || key.startsWith(f.startsWith)),
);
const accountOf = vi.hoisted(() => (id: string) => {
  const [kind, org, cp] = id.split("|");
  return {
    kind,
    organizationId: org === "_" ? null : org,
    expertProfileId: cp === "_" ? null : cp,
  };
});
const entriesWhere = vi.hoisted(
  () => (w: EntryWhere) =>
    ledger.flatMap((t) =>
      (w.transaction?.OR ?? [{ idempotencyKey: {} }]).some((o) =>
        keyMatches(t.idempotencyKey, o.idempotencyKey),
      )
        ? t.entries
            .filter(
              (e) =>
                e.accountId === w.accountId &&
                (!w.direction || e.direction === w.direction),
            )
            .map((e) => ({ ...e, transactionId: t.id }))
        : [],
    ),
);

/** The one payout account of org_1, as the returned payout snapshotted it. */
let account: { id: string; status: string } & Record<string, unknown>;

const db = vi.hoisted(() => ({
  organizationPayoutAccount: {
    findUnique: vi.fn(async () => account),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string; status: { in: string[] } };
        data: { status: string };
      }) => {
        if (
          where.id !== account.id ||
          !where.status.in.includes(account.status)
        )
          return { count: 0 };
        Object.assign(account, data);
        return { count: 1 };
      },
    ),
  },
  organizationPayout: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return {
        id: "op_0",
        organizationId: "org_1",
        orgPayoutAccountId: "opa_1",
        netPayoutPaise: 100_000,
        amountPaise: 99_900,
        tdsAmountPaise: 100,
        currency: "INR",
        organization: { name: "Org" },
      };
    }),
  },
  organizationEarnings: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  orgAuditLog: {
    create: vi.fn(async function () {
      return {};
    }),
  },
  ledgerAccount: {
    createMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  ledgerTransaction: {
    findUnique: vi.fn(
      async ({ where }: { where: { idempotencyKey: string } }) =>
        ledger.find((t) => t.idempotencyKey === where.idempotencyKey) ?? null,
    ),
    findMany: vi.fn(
      async (args: {
        where: { payoutId?: string; idempotencyKey: KeyFilter };
        select: { entries?: { where?: { direction: string } } };
      }) =>
        ledger
          .filter(
            (t) =>
              (!args.where.payoutId || t.payoutId === args.where.payoutId) &&
              keyMatches(t.idempotencyKey, args.where.idempotencyKey),
          )
          .map((t) => ({
            ...t,
            entries: t.entries
              .filter(
                (e) =>
                  !args.select.entries?.where ||
                  e.direction === args.select.entries.where.direction,
              )
              .map((e) => ({ ...e, account: accountOf(e.accountId) })),
          })),
    ),
    create: vi.fn(
      async ({
        data,
      }: {
        data: Omit<Txn, "id" | "entries"> & { entries: { create: Entry[] } };
      }) => {
        const id = `tx_${ledger.length}`;
        ledger.push({ ...data, id, entries: data.entries.create });
        return { id };
      },
    ),
  },
  ledgerEntry: {
    findMany: vi.fn(async ({ where }: { where: EntryWhere }) =>
      entriesWhere(where),
    ),
    groupBy: vi.fn(async ({ where }: { where: EntryWhere }) =>
      (["DEBIT", "CREDIT"] as const).map((direction) => ({
        direction,
        _sum: {
          amountPaise: entriesWhere({ ...where, direction }).reduce(
            (s, e) => s + e.amountPaise,
            BigInt(0),
          ),
        },
      })),
    ),
  },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown): Promise<unknown> =>
    fn(db),
  ),
}));
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));
const recordSystemEventSafe = vi.hoisted(() =>
  vi.fn(async (_e: unknown) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(),
  recordSystemEventSafe: (e: unknown) => recordSystemEventSafe(e),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/payments/tax/tds-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/tax/tds-service")
  >("../../lib/payments/tax/tds-service")),
  recordOrgTdsReversal: vi.fn(async () => undefined),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  VISIBILITY_ROLES: undefined,
  rosterForOrg: undefined,
  notifyOrgPayoutFailed: vi.fn(async () => []),
}));
vi.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: vi.fn(),
}));

import {
  getOrgPayoutEligibility,
  markOrgPayoutReversed,
} from "@/lib/payments/payouts/org-payout-service";
import { PAYOUT_ACCOUNT_PAUSED_NOTICE } from "@/lib/dashboard/earnings-state";
import {
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
} from "@/lib/payments/payouts/clawback-recovery";

const ORG_RECEIVABLE = "ORG_RECEIVABLE|org_1|_|INR";
const ORG_PAYABLE = "ORG_PAYABLE|org_1|_|INR";
const payee = { rail: "ORG" as const, organizationId: "org_1" };
const journal = (
  idempotencyKey: string,
  payoutId: string,
  dr: string,
  cr: string,
  paise: number,
) =>
  ledger.push({
    id: `tx_${ledger.length}`,
    idempotencyKey,
    kind: "ORG_PAYOUT",
    payoutId,
    entries: [
      { accountId: dr, direction: "DEBIT", amountPaise: BigInt(paise) },
      { accountId: cr, direction: "CREDIT", amountPaise: BigInt(paise) },
    ],
  });

beforeEach(() => {
  vi.clearAllMocks();
  ledger.length = 0;
  account = {
    id: "opa_1",
    status: "VERIFIED",
    payoutsAllowedFromAt: null,
    payoutsFrozenAt: null,
  };
  // op_0 completed; a ₹400 refund on one of its earnings raised a clawback on it.
  journal("clawback:rf_1:op_0", "op_0", ORG_RECEIVABLE, ORG_PAYABLE, 40_000);
});

it("voids the whole clawback when nothing recovered it, so the next payout nets nothing", async () => {
  await markOrgPayoutReversed("op_0", "bank returned funds");

  expect(ledger.map((t) => t.idempotencyKey)).toContain(
    "clawback-void:clawback:rf_1:op_0",
  );
  expect(await outstandingClawbackPaise(db as never, payee)).toBe(0);
  await expect(
    recoverClawbackOnPayout(db as never, {
      payee,
      payoutId: "op_2",
      recoverablePaise: 100_000,
    }),
  ).resolves.toBe(0);
  expect(recordSystemEventSafe).not.toHaveBeenCalled();
});

it("voids only the remainder once a later payout recovered part of it, and alerts", async () => {
  // op_1 already netted ₹250 of the ₹400 before the bank returned op_0.
  journal(
    "clawback-recovery:op_1",
    "op_1",
    ORG_PAYABLE,
    ORG_RECEIVABLE,
    25_000,
  );

  await markOrgPayoutReversed("op_0", "bank returned funds");

  const voided = ledger.find((t) =>
    t.idempotencyKey.startsWith("clawback-void:"),
  );
  expect(voided?.entries.map((e) => Number(e.amountPaise))).toEqual([
    15_000, 15_000,
  ]);
  expect(await outstandingClawbackPaise(db as never, payee)).toBe(0);
  expect(recordSystemEventSafe).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId: "org_1",
      message: expect.stringContaining(
        "PAYOUT_REVERSED_CLAWBACK_ALREADY_RECOVERED",
      ),
      context: expect.objectContaining({
        voidedPaise: 15_000,
        alreadyRecoveredPaise: 25_000,
      }),
    }),
  );
});

it("suspends the account the returned payout was sent to, tells the organisation how to resume, and the next batch refuses it", async () => {
  const { notifyOrgPayoutFailed } =
    (await import("../../lib/novu/org-workflows")) as unknown as {
      notifyOrgPayoutFailed: Mock;
    };

  await markOrgPayoutReversed("op_0", "bank returned funds");

  expect(account.status).toBe("SUSPENDED");
  expect(notifyOrgPayoutFailed).toHaveBeenCalledWith(
    "org_1",
    expect.objectContaining({
      kind: "REVERSED",
      reason: PAYOUT_ACCOUNT_PAUSED_NOTICE.ORG,
    }),
    expect.anything(),
  );
  await expect(getOrgPayoutEligibility("org_1")).resolves.toMatchObject({
    eligible: false,
    payoutAccountStatus: "SUSPENDED",
  });
});
