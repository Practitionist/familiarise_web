/**
 * The shared outbox status on real Postgres: every outbox table refuses a RETRY
 * row without a due time, a dead-lettered revocation still holds its target's
 * open key, and a dead-lettered vendor step keeps its erasure request open.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedUser } from "./seed";

// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/stream-client")>(
    "../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
// Razorpay answers for the vendor step; the outbox rows stay real.
vi.mock("../../lib/compliance/erasure/scrub-user", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/compliance/erasure/scrub-user")
  >("../../lib/compliance/erasure/scrub-user")),
  offboardPaymentVendors: async () => [],
}));

const stuckRetry = { status: "RETRY" as const, nextRetryAt: null };

async function seedErasureRequest() {
  const { userId } = await seedUser();
  return prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
}

describe("OutboxStatus on the outbox tables", () => {
  it("refuses a RETRY row without a due time on all six tables", async () => {
    const org = await prisma.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    });
    const endpoint = await prisma.webhookEndpoint.create({
      data: {
        organizationId: org.id,
        url: "https://example.invalid/hook",
        secret: "secret",
      },
    });
    const request = await seedErasureRequest();
    const writes: [string, () => Promise<unknown>][] = [
      [
        "failed_email_retry_has_due_time",
        () =>
          prisma.emailOutbox.create({
            data: {
              recipient: "a@db-tier.example.invalid",
              subject: "s",
              htmlBody: "<p>b</p>",
              emailType: "test",
              ...stuckRetry,
            },
          }),
      ],
      [
        "failed_email_batch_retry_has_due_time",
        () =>
          prisma.emailBatchOutbox.create({
            data: {
              idempotencyKey: randomUUID(),
              emailType: "test",
              payload: [],
              ...stuckRetry,
            },
          }),
      ],
      [
        "notification_outbox_retry_has_due_time",
        () =>
          prisma.notificationOutbox.create({
            data: {
              workflowId: "test",
              kind: "SINGLE",
              recipients: [],
              payload: {},
              transactionId: randomUUID(),
              ...stuckRetry,
            },
          }),
      ],
      [
        "outbound_webhook_retry_has_due_time",
        () =>
          prisma.webhookOutbox.create({
            data: {
              webhookEndpointId: endpoint.id,
              eventType: "test",
              payload: {},
              ...stuckRetry,
            },
          }),
      ],
      [
        "stream_revocation_retry_has_due_time",
        () =>
          prisma.streamRevocationOutbox.create({
            data: {
              kind: "COLLAB_REVOKE",
              userId: randomUUID(),
              planId: randomUUID(),
              ...stuckRetry,
            },
          }),
      ],
      [
        "vendor_erasure_retry_has_due_time",
        () =>
          prisma.vendorErasureOutbox.create({
            data: {
              erasureRequestId: request.id,
              vendor: "NOVU",
              vendorRef: randomUUID(),
              ...stuckRetry,
            },
          }),
      ],
    ];
    for (const [constraint, write] of writes) {
      await expect(write()).rejects.toThrow(constraint);
    }
  });

  it("keeps a target's open revocation key on a dead-lettered row until a row is SENT", async () => {
    const target = {
      kind: "COLLAB_REVOKE" as const,
      userId: randomUUID(),
      planId: randomUUID(),
    };
    const dead = await prisma.streamRevocationOutbox.create({
      data: { ...target, status: "DEAD_LETTER", attempts: 6 },
    });

    await expect(
      prisma.streamRevocationOutbox.create({ data: target }),
    ).rejects.toMatchObject({ code: "P2002" });

    await prisma.streamRevocationOutbox.update({
      where: { id: dead.id },
      data: { status: "SENT" },
    });
    await expect(
      prisma.streamRevocationOutbox.create({ data: target }),
    ).resolves.toMatchObject({ status: "PENDING" });
  });

  it("completes an erasure request only once no vendor step is owed, dead-lettered ones included", async () => {
    const blocked = await seedErasureRequest();
    const clear = await seedErasureRequest();
    // The oldest rows, so the drain reaches them before any other suite's.
    const due = (erasureRequestId: string) =>
      prisma.vendorErasureOutbox.create({
        data: {
          erasureRequestId,
          vendor: "RAZORPAY",
          vendorRef: randomUUID(),
          payload: { customerId: null, payoutAccounts: [] },
          createdAt: new Date("2000-01-01T00:00:00Z"),
        },
      });
    const [blockedRow, clearRow] = await Promise.all([
      due(blocked.id),
      due(clear.id),
    ]);
    await prisma.vendorErasureOutbox.create({
      data: {
        erasureRequestId: blocked.id,
        vendor: "NOVU",
        vendorRef: randomUUID(),
        status: "DEAD_LETTER",
        attempts: 6,
        lastError: "novu down",
      },
    });

    await retryModerationEnforcement();

    const status = (id: string) =>
      prisma.vendorErasureOutbox
        .findUniqueOrThrow({ where: { id }, select: { status: true } })
        .then((row) => row.status);
    const request = (id: string) =>
      prisma.erasureRequest
        .findUniqueOrThrow({ where: { id }, select: { status: true } })
        .then((row) => row.status);
    expect(await status(blockedRow.id)).toBe("SENT");
    expect(await status(clearRow.id)).toBe("SENT");
    expect(await request(blocked.id)).toBe("IN_PROGRESS");
    expect(await request(clear.id)).toBe("COMPLETED");
  });
});
