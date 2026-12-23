/**
 * @vitest-environment node
 *
 * A ledger finding is stored in the report's JSON: its details name the earning
 * `consultantEarningsId`, the spelling earlier reports carry.
 */

import { expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

type Call = { where?: { refundedSharePaise?: unknown } };
const reversedEarning = vi.hoisted(() => ({
  id: "earn_1",
  paymentId: "pay_1",
  refundedSharePaise: 5000,
  payment: { organizationId: null },
}));
const update = vi.hoisted(() =>
  vi.fn(async function (args: {
    where: { id: string };
    data?: { findings: unknown[] };
  }) {
    return {
      id: args.where.id,
      runAt: new Date(),
      durationMs: 0,
      isBalanced: false,
    };
  }),
);

// Every other step reads an empty ledger.
const empty = vi.hoisted(() => async () => []);
const model = vi.hoisted(
  () =>
    (overrides: Record<string, unknown> = {}) =>
      new Proxy(overrides, {
        get: (target, prop: string) =>
          target[prop] ??
          (prop === "aggregate" ? async () => ({ _sum: {} }) : empty),
      }),
);
const models: Record<string, unknown> = vi.hoisted(() => ({
  expertEarnings: model({
    findMany: async (args: Call) =>
      args.where?.refundedSharePaise ? [reversedEarning] : [],
  }),
  ledgerReconciliationReport: model({
    findFirst: async () => null,
    create: async ({ data }: { data: object }) => ({
      ...data,
      id: "rep_1",
      runAt: new Date(),
      durationMs: 0,
      isBalanced: false,
    }),
    update,
  }),
}));
const db: Record<string, unknown> = vi.hoisted(
  () =>
    new Proxy(models, {
      get: (target, prop: string) => {
        if (prop === "$transaction")
          return (fn: (tx: unknown) => unknown) => fn(db);
        if (prop === "$executeRaw" || prop === "$queryRaw") return empty;
        return (target[prop] ??= model());
      },
    }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { runReconcileLedgers } from "../../scripts/reconcile/reconcile-ledgers";

it("stores a reversed earning's id under consultantEarningsId", async () => {
  await runReconcileLedgers({ scope: "full" });
  const findings = update.mock.calls.flatMap(
    ([arg]) => arg.data?.findings ?? [],
  ) as { kind: string; details?: Record<string, unknown> }[];
  const finding = findings.find(
    (f) => f.kind === "REVERSED_EARNING_WITHOUT_REFUND_TXN",
  );
  expect(finding?.details).toMatchObject({ consultantEarningsId: "earn_1" });
  expect(finding?.details).not.toHaveProperty("expertEarningsId");
});
