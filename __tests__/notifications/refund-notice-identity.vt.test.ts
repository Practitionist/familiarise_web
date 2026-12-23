/**
 * @vitest-environment node
 *
 * A refund's bell is identified by its refund row: two refunds that read the same are two notices,
 * and one refund is one notice whichever path settles it and however that path words it.
 */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));

import {
  notifyRefundFailed,
  notifyRefundProcessed,
  type TriggerOptions,
} from "@/lib/novu/service";

type Row = { transactionId: string; payload: Record<string, unknown> };
const tx = {
  notificationOutbox: { upsert: async (q: { create: Row }) => q.create },
} as unknown as NonNullable<TriggerOptions["tx"]>;

const READS_THE_SAME = {
  organizationId: null,
  scope: "personal" as const,
  amount: 50_000,
  currency: "INR",
  dashboardUrl: "/dashboard",
};

it.each([
  ["processed", notifyRefundProcessed],
  ["failed", notifyRefundFailed],
])("a %s refund's notice is its own", async (_, notify) => {
  const ring = async (refundRowId: string, over = {}) => {
    const { staged } = await notify(
      "user-1",
      { ...READS_THE_SAME, ...over, refundRowId },
      { tx },
    );
    return staged as unknown as Row;
  };
  const first = await ring("refund-1");
  expect((await ring("refund-2")).transactionId).not.toBe(first.transactionId);
  // The webhook and the reconcile sweep add different notes to one refund.
  expect(
    (await ring("refund-1", { note: "It includes 1 session" })).transactionId,
  ).toBe(first.transactionId);
  expect(first.payload).not.toHaveProperty("refundRowId");
});
