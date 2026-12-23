/**
 * @vitest-environment node
 */

/** A paid trial's earning is written undelivered (holdUntilAt null), and completion stamps the hold. */

import { expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { stampTrialEarningsHold } from "@/lib/trials/earnings-hold";

it("a TRIAL payment resolves to a consultant and writes holdUntilAt null", () => {
  const src = readFileSync(
    `${process.cwd()}/lib/payments/payouts/earnings-service.ts`,
    "utf8",
  );
  expect(src).toContain('TRIAL: "MENTORSHIP"');
  expect(src).toContain("appointment.trial?.mentorshipPlan");
  expect(src).toMatch(
    /const holdUntilAt = payment\.appointment\?\.trial\s*\? null/,
  );
});

it("completion stamps only the rows still waiting", async () => {
  const updateMany = vi.fn(async function () {
    return { count: 1 };
  });
  const completedAt = new Date("2026-09-25T10:00:00Z");
  await stampTrialEarningsHold(
    {
      expertEarnings: {
        updateMany,
        findMany: vi.fn().mockResolvedValue([{ expertProfileId: "cp" }]),
        findFirst: vi.fn().mockResolvedValue({ createdAt: new Date(0) }),
        aggregate: vi.fn().mockResolvedValue({
          _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
        }),
      },
      organizationEarnings: { updateMany },
    } as never,
    "pay_trial",
    completedAt,
  );
  const [call] = updateMany.mock.calls as unknown as [
    { where: unknown; data: { holdUntilAt: Date } },
  ][];
  expect(call[0].where).toEqual({
    paymentId: "pay_trial",
    holdUntilAt: null,
    expertProfileId: "cp",
  });
  expect(call[0].data.holdUntilAt.getTime()).toBeGreaterThan(
    completedAt.getTime(),
  );
});
