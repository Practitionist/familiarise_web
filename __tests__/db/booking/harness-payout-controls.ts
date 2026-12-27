/**
 * Payout controls that stop, cap and hold nothing beyond a first payout, for a
 * database suite whose subject is not the controls: stored before the suite,
 * removed after it, so the next suite reads the starting values again.
 */
import { afterAll, beforeAll } from "vitest";
import prisma from "../../../lib/prisma";

export function openPayoutControlsForSuite(): void {
  beforeAll(async () => {
    await prisma.platformPayoutConfig.deleteMany();
    await prisma.platformPayoutConfig.create({
      data: {
        id: "singleton",
        payoutsStopped: false,
        autoApproveLimitPaise: 1_000_000_000_000,
        perPayoutCapPaise: null,
        platformDailyCapPaise: null,
        expertDailyCapPaise: null,
      },
    });
  });
  afterAll(async () => {
    await prisma.platformPayoutConfig.deleteMany();
  });
}
