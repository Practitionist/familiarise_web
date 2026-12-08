/**
 * The pending-age gauges read the same ages whether a column is a plain
 * timestamp (today) or a timestamptz (after the cutover), on any session zone.
 * Each case runs in one rolled-back transaction: the fixtures and the column
 * conversion are written on the UTC session, then the zone changes for the read.
 */
import { randomUUID } from "node:crypto";

import { readPendingAges } from "../../../lib/cron/pending-ages";
import { inRolledBackTransaction, toTimestamptz } from "../rollback-harness";

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

async function gaugesOn(zone: string, receivedAt: "plain" | "timestamptz") {
  return inRolledBackTransaction(async (tx) => {
    if (receivedAt === "timestamptz") {
      await tx.$executeRawUnsafe(toTimestamptz("WebhookEvent", "receivedAt"));
    }
    // Other suites' rows leave these two queues, so the fixtures are their oldest.
    await tx.$executeRawUnsafe(
      `UPDATE "WebhookEvent" SET processed = true, "processedAt" = now() WHERE processed = false`,
    );
    await tx.$executeRawUnsafe(
      `UPDATE "FailedEmail" SET status = 'SENT' WHERE status IN ('PENDING', 'RETRY')`,
    );
    await tx.webhookEvent.create({
      data: {
        provider: "razorpay",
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
  it.each([
    ["UTC", "plain"],
    ["UTC", "timestamptz"],
    ["Asia/Kolkata", "plain"],
    ["Asia/Kolkata", "timestamptz"],
    ["America/New_York", "plain"],
    ["America/New_York", "timestamptz"],
  ] as const)(
    "reads the true ages on a %s session with a %s receivedAt",
    async (zone, receivedAt) => {
      expect(await gaugesOn(zone, receivedAt)).toEqual({
        webhookEvents: 2 * 3600,
        emailRetries: 3 * 3600,
      });
    },
  );
});
