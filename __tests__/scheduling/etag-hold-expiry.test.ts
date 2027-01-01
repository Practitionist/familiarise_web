/**
 * @vitest-environment node
 */

/**
 * The grid's ETag must move when a PENDING hold lapses by the clock alone (no
 * row written), when a cell enters the booking lead time, and when the
 * expert is soft-deleted, or pollers keep a stale grid through 304s.
 */

import { describe, expect, it } from "vitest";
import {
  availabilityGridEtag,
  leadTimeBucket,
  readAvailabilityGridMarker,
  mentorshipQuotaFold,
  type AvailabilityGridEtagKey,
  type AvailabilityGridMarker,
} from "@/lib/scheduling/availabilityGridMarker";
import type { Db } from "@/lib/prisma";

const MINUTE = 60 * 1000;

const marker = (
  overrides: Partial<AvailabilityGridMarker> = {},
): AvailabilityGridMarker => ({
  profileUpdatedAt: new Date("2026-09-01T10:00:00.000Z"),
  expertDeletedAt: null,
  availabilityUpdatedAt: new Date("2026-09-01T11:00:00.000Z"),
  availabilityRowCount: 3,
  paymentsUpdatedAt: new Date("2026-09-06T09:00:00.000Z"),
  slotsUpdatedAt: new Date("2026-09-06T09:00:00.000Z"),
  slotRowCount: 2,
  collaboratorsUpdatedAt: null,
  requestsUpdatedAt: new Date("2026-09-06T09:00:00.000Z"),
  nextHoldExpiry: null,
  ...overrides,
});

const key = (
  overrides: Partial<AvailabilityGridEtagKey> = {},
): AvailabilityGridEtagKey => ({
  expertId: "cp-1",
  startIso: "2026-09-07T00:00:00.000Z",
  endIso: "2026-09-14T00:00:00.000Z",
  timezone: "Asia/Kolkata",
  includeAppointmentDetails: false,
  learnerUserId: "user-learner",
  leadBucket: 1000,
  leadMs: 15 * 60_000,
  ...overrides,
});

describe("availabilityGridEtag clock folds", () => {
  it("a grid that leaves out the caller's own seats is a different tag", () => {
    expect(availabilityGridEtag(marker(), key())).not.toBe(
      availabilityGridEtag(marker(), key({ overOwnSeats: true })),
    );
  });

  it("a different purpose's lead time is a different tag", () => {
    expect(availabilityGridEtag(marker(), key())).not.toBe(
      availabilityGridEtag(marker(), key({ leadMs: 24 * 60 * 60_000 })),
    );
  });

  it("changes when the earliest live hold lapses with no row written", () => {
    // Two PENDING holds; the marker carries the earliest still-future deadline.
    const firstHold = new Date("2026-09-07T10:30:00.000Z");
    const secondHold = new Date("2026-09-07T11:00:00.000Z");
    const before = availabilityGridEtag(
      marker({ nextHoldExpiry: firstHold }),
      key(),
    );
    // After 10:30 the first hold drops out of `expiresAt > now()`; every
    // timestamp and count is unchanged.
    const afterFirst = availabilityGridEtag(
      marker({ nextHoldExpiry: secondHold }),
      key(),
    );
    const afterBoth = availabilityGridEtag(
      marker({ nextHoldExpiry: null }),
      key(),
    );
    expect(afterFirst).not.toBe(before);
    expect(afterBoth).not.toBe(afterFirst);
    expect(
      availabilityGridEtag(marker({ nextHoldExpiry: firstHold }), key()),
    ).toBe(before);
  });

  it("changes when a cell crosses into the lead time", () => {
    // 09:44 + 15 min = 09:59 → bucket ends 10:00; 09:46 + 15 = 10:01 → next.
    const at0944 = Date.parse("2026-09-07T09:44:00.000Z");
    const at0946 = at0944 + 2 * MINUTE;
    const at0950 = at0944 + 6 * MINUTE;
    expect(leadTimeBucket(at0946)).toBe(leadTimeBucket(at0944) + 1);
    expect(leadTimeBucket(at0950)).toBe(leadTimeBucket(at0946));
    expect(
      availabilityGridEtag(
        marker(),
        key({ leadBucket: leadTimeBucket(at0944) }),
      ),
    ).not.toBe(
      availabilityGridEtag(
        marker(),
        key({ leadBucket: leadTimeBucket(at0946) }),
      ),
    );
  });

  it("changes when the expert is soft-deleted", () => {
    expect(
      availabilityGridEtag(
        marker({ expertDeletedAt: new Date("2026-09-07T08:00:00.000Z") }),
        key(),
      ),
    ).not.toBe(availabilityGridEtag(marker(), key()));
  });

  it("changes when the mentorship's occurrences move outside the window", () => {
    const base = {
      mentorshipId: "sub-1",
      mentorshipUpdatedAt: new Date("2026-09-01T00:00:00.000Z"),
      occurrenceCount: 1,
      occurrencesUpdatedAt: new Date("2026-09-02T00:00:00.000Z"),
      todayKey: "2026-09-07",
    };
    const fold = mentorshipQuotaFold(base);
    for (const changed of [
      { ...base, occurrencesUpdatedAt: new Date("2026-09-03T00:00:00.000Z") },
      { ...base, occurrenceCount: 2 },
      { ...base, releasingIds: ["occ-1"] },
      { ...base, todayKey: "2026-09-08" },
      { ...base, mentorshipUpdatedAt: new Date("2026-09-04T00:00:00.000Z") },
    ]) {
      expect(mentorshipQuotaFold(changed)).not.toBe(fold);
    }
    expect(availabilityGridEtag(marker(), key({ quotaFold: fold }))).not.toBe(
      availabilityGridEtag(marker(), key()),
    );
  });
});

describe("readAvailabilityGridMarker SQL shape", () => {
  async function capturedSql(): Promise<{ sql: string; values: unknown[] }> {
    let sql = "";
    let values: unknown[] = [];
    const db = {
      $queryRaw: async (strings: TemplateStringsArray, ...args: unknown[]) => {
        sql = strings.join("$?");
        values = args;
        return [];
      },
    } as unknown as Db;
    await readAvailabilityGridMarker(
      db,
      "cp-1",
      "user-learner",
      {
        startsAt: new Date("2026-09-07T00:00:00.000Z"),
        endsAt: new Date("2026-09-14T00:00:00.000Z"),
      },
      { webinarId: "web-1" },
    );
    return { sql: sql.replace(/\s+/g, " "), values };
  }

  it("folds the earliest still-future hold deadline, an order's or a trial's, over every reached appointment", async () => {
    const { sql, values } = await capturedSql();
    const hold = sql.slice(sql.indexOf('min(p."expiresAt")'));
    expect(hold).toMatch(
      /^min\(p\."expiresAt"\) AS t FROM "Payment" p JOIN reach r ON r\.id = p\."appointmentId" WHERE p\."paymentStatus" = 'PENDING' AND p\."expiresAt" > now\(\) UNION ALL SELECT min\(ts\."paymentDueAt"\) FROM "Trial" ts JOIN reach r ON r\.id = ts\."appointmentId" WHERE ts\.status::text = 'AWAITING_PAYMENT' AND ts\."paymentDueAt" > now\(\) UNION ALL/,
    );
    // `reach` spans the expert, learner and co-host arms, in the window.
    expect(sql).toContain('WHERE p."userId" = $?');
    expect(values).toContain("user-learner");
    expect(sql).toContain(
      'JOIN "Collaborator" cb ON cb."webinarPlanId" = w."webinarPlanId"',
    );
    expect(sql).toMatch(
      /reach AS \( SELECT k\.id FROM candidates k WHERE EXISTS/,
    );
  });

  it("folds an unanswered request's own deadline, 48 hours or 30 days, unless it is being moved", async () => {
    const { sql, values } = await capturedSql();
    const requests = sql.slice(
      sql.indexOf('min(d."releasesAt")'),
      sql.indexOf('AS "nextHoldExpiry"'),
    );
    expect(requests).toContain(`c."bookingSource"::text = 'REQUEST_SUBMITTED'`);
    expect(requests).toContain(
      `sb."bookingSource"::text = 'REQUEST_SUBMITTED'`,
    );
    expect(requests).toContain(`rr.status::text = 'PENDING_REVIEW'`);
    expect(requests).toContain(`o."completionStatus"::text = 'RESCHEDULED'`);
    expect(values).toEqual(
      expect.arrayContaining([48 * 60 * 60, 30 * 24 * 60 * 60]),
    );
  });

  it("reaches what a buyer who is also an expert hosts or co-hosts, but not their published hours", async () => {
    const { sql } = await capturedSql();
    expect(sql).toMatch(
      /calendars AS \( SELECT e\.id, e\."userId" FROM expert e UNION SELECT v\.id, v\."userId" FROM "ExpertProfile" v WHERE v\."userId" = \$\? \)/,
    );
    const candidates = sql.slice(
      sql.indexOf("candidates AS ("),
      sql.indexOf("reach AS ("),
    );
    expect(candidates).not.toMatch(/JOIN expert co /);
    expect(sql).toMatch(
      /FROM "Collaborator" cb JOIN calendars co ON co\.id = cb\."expertProfileId"\) AS "collaboratorsUpdatedAt"/,
    );
    expect(sql).toMatch(/FROM "AvailabilityWindowWeekly" w JOIN expert co ON/);
  });

  it("reads the expert's tombstone", async () => {
    const { sql } = await capturedSql();
    expect(sql).toContain('AS "expertDeletedAt"');
  });
});
