/**
 * @vitest-environment node
 */

/**
 * #691 — the ORG_* family rides the outbox. Pins: an org helper stages one
 * MULTI row for the roster and attempts it inline; with `{ tx }` the roster
 * and the row both go through the transaction, nothing is sent, and the
 * staged row comes back for the post-commit attempt.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockTriggerBulk = vi.hoisted(() => vi.fn());
const mockUpsert = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());
const mockUserFindMany = vi.hoisted(() => vi.fn());

vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({
    triggerBulk: (...args: unknown[]) => mockTriggerBulk(...args),
  }),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    notificationOutbox: {
      upsert: (...args: unknown[]) => mockUpsert(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
    orgMembership: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
    user: {
      findMany: (...args: unknown[]) => mockUserFindMany(...args),
    },
  },
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { notifyOrgWalletLow } from "@/lib/novu/org-workflows";

const roster = [{ userId: "user-b" }, { userId: "user-a" }];
const payload = {
  orgName: "Acme",
  balancePaise: 1000,
  minimumPaise: 5000,
  currency: "INR",
  topUpUrl: "/dashboard/wallet",
};

function stagedRow(args: { create: Record<string, unknown> }) {
  return {
    id: "row-1",
    workflowId: args.create.workflowId,
    kind: args.create.kind,
    recipients: args.create.recipients,
    payload: args.create.payload,
    transactionId: args.create.transactionId,
    attempts: 0,
    status: "PENDING",
  };
}

beforeEach(() => {
  mockFindMany.mockResolvedValue(roster);
  mockUpsert.mockImplementation(async (args) => stagedRow(args));
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockUserFindMany.mockImplementation(
    async (args: { where: { id: { in: string[] } } }) =>
      args.where.id.in.map((id) => ({ id, erasedAt: null })),
  );
  mockTriggerBulk.mockImplementation(async function (body: {
    events: unknown[];
  }) {
    return {
      headers: {},
      result: body.events.map(() => ({
        acknowledged: true,
        status: "processed",
      })),
    };
  });
});
afterEach(() => vi.clearAllMocks());

describe("org helpers ride the outbox (#691)", () => {
  it("stages one MULTI row for the roster and attempts it inline", async () => {
    const staged = await notifyOrgWalletLow("org-1", payload);

    expect(mockUpsert).toHaveBeenCalledTimes(1);
    const { create } = mockUpsert.mock.calls[0][0];
    expect(create.kind).toBe("MULTI");
    expect(create.workflowId).toBe(NOVU_WORKFLOWS.ORG_WALLET_LOW);
    expect(create.recipients).toEqual(["user-b", "user-a"]);
    expect(mockTriggerBulk).toHaveBeenCalledTimes(1);
    expect(
      mockTriggerBulk.mock.calls[0][0].events.map((e: { to: string }) => e.to),
    ).toEqual(["user-b", "user-a"]);
    expect(staged).toEqual([]);
  });

  it("with { tx } reads the roster and stages through the tx, sends nothing, returns the row", async () => {
    const txUpsert = vi.fn(async (args) => stagedRow(args));
    const txFindMany = vi.fn().mockResolvedValue(roster);
    const tx = {
      notificationOutbox: { upsert: txUpsert },
      orgMembership: { findMany: txFindMany },
    };

    const staged = await notifyOrgWalletLow("org-1", payload, {
      tx: tx as never,
      entityRef: "org:org-1",
    });

    expect(txFindMany).toHaveBeenCalledTimes(1);
    expect(mockFindMany).not.toHaveBeenCalled();
    expect(txUpsert).toHaveBeenCalledTimes(1);
    expect(txUpsert.mock.calls[0][0].create.entityRef).toBe("org:org-1");
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockTriggerBulk).not.toHaveBeenCalled();
    expect(staged).toHaveLength(1);
    expect(staged[0].workflowId).toBe(NOVU_WORKFLOWS.ORG_WALLET_LOW);
  });
});
