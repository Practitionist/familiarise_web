/**
 * @vitest-environment node
 */

/**
 * Full and organization audits share the scheduled slice's lease and can
 * resume an idle checkpoint without a separate report-age gate.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: {
        user: { id: "admin_1", role: "ADMIN" },
        session: { createdAt: new Date() },
      },
    };
  }),
}));

const findMany = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    ledgerReconciliationReport: {
      findMany: (...args: unknown[]) => findMany(...args),
    },
    opsActionLog: {
      create: vi.fn(async function () {
        return { id: "ops_1" };
      }),
    },
  },
}));

type RunArgs = {
  scope: string;
  triggeredById?: string;
  onWalletDrift?: (id: string, findings: Finding[]) => Promise<void>;
};
const runReconcileLedgers = vi.hoisted(() =>
  vi.fn(async function (_args: RunArgs) {
    return {
      id: "rep_1",
      isBalanced: true,
      summary: { status: "COMPLETED" },
      findings: [] as Finding[],
    };
  }),
);
const freezeDriftedWallets = vi.hoisted(() =>
  vi.fn(async (_report: unknown, frozen: unknown[]) => frozen),
);
vi.mock("../../lib/payments/wallet-freeze", () => ({
  freezeDriftedWallets: (...args: [unknown, unknown[]]) =>
    freezeDriftedWallets(...args),
}));
vi.mock("../../scripts/reconcile/reconcile-ledgers", () => ({
  runReconcileLedgers: (args: RunArgs) => runReconcileLedgers(args),
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/reconcile-ledgers/route";
import { CronLockHeldError } from "../../lib/cron/with-cron-lock";
import type { Finding } from "../../scripts/reconcile/reconcile-ledgers";

const fetchMock = vi.fn(async () => new Response(null, { status: 202 }));

const REASON = { reason: "nightly drift check" };
const ROUTE = { params: Promise.resolve({}) };

function post(body: Record<string, unknown>) {
  return new NextRequest("https://x.test/api/admin/reconcile-ledgers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...REASON, ...body }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe("POST /api/admin/reconcile-ledgers", () => {
  it("advances a full-scope audit in-process and answers 200 with its report", async () => {
    const res = await POST(post({}), ROUTE);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toEqual({
      id: "rep_1",
      isBalanced: true,
      summary: { status: "COMPLETED" },
      findings: [],
      frozenWallets: [],
    });
    expect(runReconcileLedgers).toHaveBeenCalledWith({
      scope: "full",
      triggeredById: "admin_1",
      onWalletDrift: expect.any(Function),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resumes idle checkpoints through the audit instead of refusing a RUNNING report", async () => {
    const res = await POST(post({}), ROUTE);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.id).toBe("rep_1");
    expect(findMany).not.toHaveBeenCalled();
    expect(runReconcileLedgers).toHaveBeenCalled();
  });

  it("answers 409 when the reconcile-ledgers cron lock is held", async () => {
    runReconcileLedgers.mockRejectedValueOnce(
      new CronLockHeldError("reconcile-ledgers"),
    );

    const res = await POST(post({}), ROUTE);
    expect(res.status).toBe(409);
  });

  it("freezes the wallet page even when a later comparison fails", async () => {
    const drift: Finding = {
      kind: "WALLET_BALANCE_DRIFT",
      billingAccountId: "account-1",
      expectedPaise: 100,
      actualPaise: 0,
      deltaPaise: -100,
    };
    runReconcileLedgers.mockImplementationOnce(async (args) => {
      await args.onWalletDrift?.("rep_1", [drift]);
      throw new Error("later comparison failed");
    });
    const res = await POST(post({}), ROUTE);
    expect(res.status).toBe(500);
    expect(freezeDriftedWallets).toHaveBeenCalledWith(
      { id: "rep_1", findings: [drift] },
      [],
    );
  });

  it("refuses a run without a reason", async () => {
    const res = await POST(
      new NextRequest("https://x.test/api/admin/reconcile-ledgers", {
        method: "POST",
        body: "{}",
      }),
      ROUTE,
    );
    expect(res.status).toBe(400);
    expect(runReconcileLedgers).not.toHaveBeenCalled();
  });

  it("advances an org-scoped audit synchronously", async () => {
    const res = await POST(post({ organizationId: "org_1" }), ROUTE);

    expect(res.status).toBe(200);
    expect(runReconcileLedgers).toHaveBeenCalledWith({
      scope: "org:org_1",
      organizationId: "org_1",
      triggeredById: "admin_1",
      onWalletDrift: expect.any(Function),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("does not re-freeze a historical wallet finding when resuming after its page", async () => {
  const drift: Finding = {
    kind: "WALLET_BALANCE_DRIFT",
    billingAccountId: "ba-old",
    expectedPaise: 0,
    actualPaise: 100,
    deltaPaise: 100,
  };
  runReconcileLedgers.mockResolvedValueOnce({
    id: "rep-old",
    isBalanced: false,
    summary: { status: "RUNNING" },
    findings: [drift],
  });
  const response = await POST(post({}), ROUTE);
  expect(response.status).toBe(200);
  expect(freezeDriftedWallets).not.toHaveBeenCalled();
  expect((await response.json()).data.summary.status).toBe("RUNNING");
});

it("returns attention only for a completed discrepant report", async () => {
  runReconcileLedgers.mockResolvedValueOnce({
    id: "rep-dirty",
    isBalanced: false,
    summary: { status: "COMPLETED" },
    findings: [],
  });
  expect((await POST(post({}), ROUTE)).status).toBe(207);
});
