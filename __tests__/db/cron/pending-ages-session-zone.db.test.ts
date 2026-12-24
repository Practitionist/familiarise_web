/**
 * The raw-statement gauges read the same ages on any session zone. Each case runs
 * in one rolled-back transaction: the fixtures are written on the UTC session,
 * then the zone changes for the read. A scheduling gauge binds `now` through
 * Prisma as its sweep does, so it is read on the UTC session the app runs on.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { readPendingAges } from "../../../lib/cron/pending-ages";
import { OUTBOX_DRAINABLE } from "../../../lib/outbox/status";
import { inRolledBackTransaction } from "../rollback-harness";

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

async function gaugesOn(zone: string) {
  return inRolledBackTransaction(async (tx) => {
    // Other suites' rows leave these two queues, so the fixtures are their oldest.
    await tx.$executeRawUnsafe(
      `DELETE FROM "WebhookEvent" WHERE "isProcessed" = false`,
    );
    await tx.$executeRawUnsafe(
      `UPDATE "EmailOutbox" SET status = 'SENT' WHERE status IN ('PENDING', 'RETRY')`,
    );
    await tx.webhookEvent.create({
      data: {
        provider: "RAZORPAY",
        eventId: `db-tier-${randomUUID()}`,
        eventType: "payment.captured",
        payload: {},
        receivedAt: new Date(NOW.getTime() - 2 * HOUR_MS),
      },
    });
    await tx.emailOutbox.create({
      data: {
        recipient: "gauge@db-tier.example.invalid",
        subject: "Database tier",
        htmlBody: "<p>Database tier</p>",
        emailType: "db-tier",
        status: "RETRY",
        nextRetryAt: new Date(NOW.getTime() - 3 * HOUR_MS),
      },
    });
    await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
    const ages = await readPendingAges(tx, NOW);
    return {
      webhookEvents: ages.webhookEvents,
      emailRetries: ages.emailRetries,
    };
  });
}

describe("readPendingAges", () => {
  it.each(["UTC", "Asia/Kolkata", "America/New_York"])(
    "reads the true ages on a %s session",
    async (zone) => {
      expect(await gaugesOn(zone)).toEqual({
        webhookEvents: 2 * 3600,
        emailRetries: 3 * 3600,
      });
    },
  );

  it("reads a scheduling gauge as the age of the oldest row its sweep is due to take", async () => {
    const ages = await inRolledBackTransaction(async (tx) => {
      // Other suites' rows leave the drainer's queue, so the fixtures are all it holds.
      await tx.streamRevocationOutbox.updateMany({
        where: { status: { in: [...OUTBOX_DRAINABLE] } },
        data: { status: "SENT" },
      });
      const staged = (hoursAgo: number, retryInHours?: number) =>
        tx.streamRevocationOutbox.create({
          data: {
            kind: "COLLAB_REVOKE",
            userId: randomUUID(),
            planId: randomUUID(),
            createdAt: new Date(NOW.getTime() - hoursAgo * HOUR_MS),
            ...(retryInHours === undefined
              ? {}
              : {
                  status: "RETRY",
                  attempts: 1,
                  nextRetryAt: new Date(NOW.getTime() + retryInHours * HOUR_MS),
                }),
          },
        });
      await staged(2);
      await staged(1);
      // Older, but backing off for another hour: the drainer does not take it yet.
      await staged(5, 1);
      return readPendingAges(tx, NOW);
    });

    expect(ages.accessRevocations).toBe(2 * 3600);
  });
});
