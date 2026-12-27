import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const schema = read("prisma/schema.prisma");
const sidecar = read("prisma/sql/check-constraints.sql");

/** Model name, table and the constraint that refuses a RETRY row without a due time. */
const OUTBOXES = [
  ["WebhookOutbox", "WebhookOutbox", "outbound_webhook"],
  ["EmailOutbox", "EmailOutbox", "failed_email"],
  ["EmailBatchOutbox", "EmailBatchOutbox", "failed_email_batch"],
  ["NotificationOutbox", "NotificationOutbox", "notification_outbox"],
  ["StreamRevocationOutbox", "StreamRevocationOutbox", "stream_revocation"],
  ["VendorErasureOutbox", "VendorErasureOutbox", "vendor_erasure"],
] as const;

function block(kind: "model" | "enum", name: string): string {
  const match = new RegExp(`^${kind} ${name} \\{([^}]*)\\}`, "m").exec(schema);
  if (!match) throw new Error(`${kind} ${name} not found`);
  return match[1];
}

describe("one OutboxStatus for every outbox", () => {
  it("has the six values and replaces the three older enums", () => {
    const values = block("enum", "OutboxStatus")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^[A-Z_]+$/.test(line));
    expect(values).toEqual([
      "PENDING",
      "IN_FLIGHT",
      "RETRY",
      "SENT",
      "FAILED",
      "DEAD_LETTER",
    ]);
    for (const old of [
      "DeliveryStatus",
      "EmailDeliveryStatus",
      "RetryStatus",
    ]) {
      expect(schema).not.toMatch(new RegExp(`\\b${old}\\b`));
    }
  });

  it.each(OUTBOXES)(
    "%s (%s) uses it, and refuses a RETRY row without a due time",
    (model, table, prefix) => {
      expect(block("model", model)).toMatch(
        /^\s*status\s+OutboxStatus\s+@default\(PENDING\)\s*$/m,
      );
      expect(sidecar).toContain(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${prefix}_retry_has_due_time"\n` +
          `  CHECK ("status" <> 'RETRY' OR "nextRetryAt" IS NOT NULL);`,
      );
    },
  );

  it("frees the open revocation key only once a row is SENT", () => {
    expect(sidecar).toContain(
      `WHERE "erasureRequestId" IS NULL AND "status" <> 'SENT';`,
    );
  });
});
