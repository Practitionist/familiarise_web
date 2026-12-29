/**
 * @vitest-environment node
 */

/**
 * "I can't make this session": what the expert's button sends is what the drop
 * route's schema parses, and the button offers the drop on the route's rules.
 */
import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { dropRequest } from "@/lib/booking/plan-session-request";
import {
  dropBlock,
  dropConfirmCopy,
  dropStrike,
} from "@/lib/booking/session-drop-rules";
import { SessionDropSchema } from "@/schemas/appointments";

const HOUR = 3_600_000;
const NOW = new Date("2026-12-12T10:00:00.000Z");

it.each([true, false])(
  "the button's request with acceptsStrike %s reaches the drop route and parses with its schema",
  (acceptsStrike) => {
    const { url, init } = dropRequest("appt-1", "occ-1", acceptsStrike);
    expect(url).toBe("/api/appointments/appt-1/occurrences/occ-1/drop");
    const route = path.join(
      __dirname,
      "../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop/route.ts",
    );
    expect(fs.existsSync(route)).toBe(true);
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Idempotency-Key": expect.any(String),
    });
    expect(SessionDropSchema.parse(JSON.parse(String(init.body)))).toEqual({
      acceptsStrike,
    });
  },
);

it("the route refuses a body that does not say whether the strike was shown", () => {
  expect(SessionDropSchema.safeParse({}).success).toBe(false);
  expect(
    SessionDropSchema.safeParse({ acceptsStrike: true, note: "x" }).success,
  ).toBe(false);
});

it.each([
  { hours: 30, dropped: 0, open: false, block: null, strike: null },
  { hours: 30, dropped: 1, open: false, block: null, strike: null },
  { hours: 10, dropped: 1, open: false, block: null, strike: "LATE" },
  { hours: 48, dropped: 2, open: false, block: null, strike: "PAST_FREE" },
  { hours: 48, dropped: 5, open: false, block: null, strike: "PAST_FREE" },
  { hours: 10, dropped: 2, open: false, block: null, strike: "PAST_FREE" },
  { hours: 30, dropped: 0, open: true, block: "RESCHEDULE_OPEN", strike: null },
  { hours: -1, dropped: 0, open: false, block: "STARTED", strike: "LATE" },
])(
  "a session $hours h ahead with $dropped drops used (reschedule open: $open) is blocked by $block, strike $strike",
  ({ hours, dropped, open, block, strike }) => {
    const startsAt = new Date(NOW.getTime() + hours * HOUR);
    expect(dropBlock({ startsAt, now: NOW, rescheduleOpen: open })).toBe(block);
    expect(dropStrike({ startsAt, now: NOW, sessionsDropped: dropped })).toBe(
      strike,
    );
  },
);

it("the confirm names the strike and why, and says nothing of one when there is none", () => {
  expect(dropConfirmCopy(null)).not.toContain("a strike is added");
  expect(dropConfirmCopy("LATE")).toContain(
    "starts in less than 24 hours, so a strike is added",
  );
  expect(dropConfirmCopy("PAST_FREE")).toContain(
    "already dropped 2 sessions of this plan, so a strike is added to your reliability record whatever the notice",
  );
});
