/**
 * @jest-environment node
 *
 * A ledger finding is stored in the report's JSON: its details name the earning
 * `consultantEarningsId`, the spelling earlier reports carry.
 */

jest.mock("@sentry/nextjs", () => ({
  captureException: jest.fn(),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: jest.requireActual("../fixtures/lock-mocks").runWithLease,
}));

type Call = { where?: { refundedShareAmount?: unknown } };
const reversedEarning = {
  id: "earn_1",
  paymentId: "pay_1",
  refundedShareAmount: 5000,
  payment: { organizationId: null },
};
const update = jest.fn(
  async (args: { where: { id: string }; data?: { findings: unknown[] } }) => ({
    id: args.where.id,
    runAt: new Date(),
    durationMs: 0,
    isBalanced: false,
  }),
);

// Every other step reads an empty ledger.
const empty = async () => [];
const model = (overrides: Record<string, unknown> = {}) =>
  new Proxy(overrides, {
    get: (target, prop: string) =>
      target[prop] ??
      (prop === "aggregate" ? async () => ({ _sum: {} }) : empty),
  });
const models: Record<string, unknown> = {
  expertEarnings: model({
    findMany: async (args: Call) =>
      args.where?.refundedShareAmount ? [reversedEarning] : [],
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
};
const db: Record<string, unknown> = new Proxy(models, {
  get: (target, prop: string) => {
    if (prop === "$transaction")
      return (fn: (tx: unknown) => unknown) => fn(db);
    if (prop === "$executeRaw" || prop === "$queryRaw") return empty;
    return (target[prop] ??= model());
  },
});
jest.mock("../../lib/prisma", () => ({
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
