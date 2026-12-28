/** A capture whose referral step fails keeps its booking and leaves a record the vest job retries from. */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@/lib/observability/report", () => ({ reportSentryError: vi.fn() }));

import type { Tx } from "@/lib/prisma";
import {
  recordReferralCaptureInSavepoint,
  REFERRAL_RETRY_SCOPE,
} from "@/lib/referrals/capture";
import { reportSentryError } from "@/lib/observability/report";

const statements: string[] = [];
const createMany = vi.fn();
const tx = {
  $executeRaw: async (parts: TemplateStringsArray) => {
    statements.push(parts.join(""));
    return 0;
  },
  payment: { findUniqueOrThrow: async () => ({ userId: "buyer" }) },
  idempotencyRecord: { createMany },
} as unknown as Tx;

beforeEach(() => {
  statements.length = 0;
  vi.clearAllMocks();
  createMany.mockResolvedValue({ count: 1 });
});

const capture = (expertProfileId: () => Promise<string | null>) =>
  recordReferralCaptureInSavepoint(tx, { paymentId: "pay-1", expertProfileId });
const failing = () => Promise.reject(new Error("write failed"));

it("records the payment to retry, once, after the failed step rolled back", async () => {
  await expect(capture(failing)).resolves.toBeUndefined();

  expect(createMany).toHaveBeenCalledWith({
    data: expect.objectContaining({
      scope: REFERRAL_RETRY_SCOPE,
      key: "pay-1",
      userId: "buyer",
    }),
    skipDuplicates: true,
  });
  expect(statements).toEqual([
    "SAVEPOINT sp_referral_capture",
    "ROLLBACK TO SAVEPOINT sp_referral_capture",
    "SAVEPOINT sp_referral_retry",
    "RELEASE SAVEPOINT sp_referral_retry",
  ]);
});

it("keeps the booking when the record can't be written either, and says so", async () => {
  createMany.mockRejectedValue(new Error("write failed"));
  await expect(capture(failing)).resolves.toBeUndefined();

  expect(statements.at(-1)).toBe("ROLLBACK TO SAVEPOINT sp_referral_retry");
  expect(reportSentryError).toHaveBeenLastCalledWith(
    expect.any(Error),
    expect.objectContaining({ op: "recordOwedReferralCapture" }),
  );
});

it("records nothing when the step went through", async () => {
  await capture(async () => null);
  expect(createMany).not.toHaveBeenCalled();
});
