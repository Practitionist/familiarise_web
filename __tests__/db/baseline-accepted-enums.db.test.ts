/**
 * The accepted enums on real Postgres: a value outside the enum is refused as
 * invalid input, a resolution ("720p") and an end reason ("call_ended") are
 * stored as their text through `@map`,
 * and a payout is a batch payout unless it says it is instant.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import { inRolledBackTransaction } from "./rollback-harness";
import { relaxedInsert, type Values } from "./relaxed-insert-harness";

const outcome = (table: string, values: Values) =>
  inRolledBackTransaction((tx) => relaxedInsert(tx, table, values)).then(
    () => null,
    (error: unknown) => String(error),
  );

describe("baseline accepted enums", () => {
  it.each([
    ["WebhookEvent", "provider", "STREAM", "razorpay"],
    ["Lead", "sourceCategory", "TEAM_TRAINING", "team-training"],
    [
      "Referral",
      "qualifyingAction",
      "FIRST_PAID_BOOKING_RECEIVED",
      "first_paid_booking",
    ],
    ["PlatformVideoConfig", "recordingQuality", "1080p", "P1080"],
    ["Meeting", "endedReason", "call_ended", "CALL_ENDED"],
  ])(
    "%s.%s takes %s and refuses %s",
    async (table, column, accepted, refused) => {
      expect(await outcome(table, { [column]: accepted })).toBeNull();
      expect(await outcome(table, { [column]: refused })).toContain(
        "invalid input value for enum",
      );
    },
  );

  it("keeps a resolution's database label as its text, not the enum's name", async () => {
    const labels = await inRolledBackTransaction((tx) =>
      tx.$queryRawUnsafe<{ labels: string }[]>(
        `SELECT enum_range(NULL::"VideoResolution")::text AS labels`,
      ),
    );
    expect(labels[0].labels).toBe("{480p,720p,1080p}");
  });

  it("stores an end reason as its lowercase label, the text a raw read returns", async () => {
    const labels = await inRolledBackTransaction((tx) =>
      tx.$queryRawUnsafe<{ labels: string }[]>(
        `SELECT enum_range(NULL::"MeetingEndReason")::text AS labels`,
      ),
    );
    expect(labels[0].labels).toBe(
      "{call_ended,maintenance,org_deactivated,org_deleted,session_timeout,ended_early,stream_ended,reconciled,reconciled_no_end,stream_not_found,stream_not_configured}",
    );
  });

  it("an expert payout is a batch payout unless it is marked instant", async () => {
    const isInstant = await inRolledBackTransaction(async (tx) => {
      const id = randomUUID();
      await relaxedInsert(tx, "ExpertPayout", { id });
      const rows = await tx.$queryRawUnsafe<{ isInstant: boolean }[]>(
        `SELECT "isInstant" FROM "ExpertPayout" WHERE "id" = $1`,
        id,
      );
      return rows[0].isInstant;
    });
    expect(isInstant).toBe(false);
  });
});
