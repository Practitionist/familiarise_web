/**
 * @vitest-environment node
 */

/**
 * A staff booking row shows one session, one open reschedule and one payment.
 * Each is the first of an ordered read, and the id breaks a tie on the time, so
 * two reads of the same booking never show different ones.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { staffRowSelect } from "@/lib/data/staff-appointment-row";

const where = { deletedAt: null };

it("picks the first session by start time, then id", () => {
  const select = staffRowSelect({ where, pick: "first" });
  expect(select.occurrences).toMatchObject({
    where,
    take: 1,
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
});

it("picks the last session by start time, then id", () => {
  const select = staffRowSelect({ where, pick: "last" });
  expect(select.occurrences).toMatchObject({
    take: 1,
    orderBy: [{ startsAt: "desc" }, { id: "desc" }],
  });
});

it("picks the newest open reschedule and the newest payment by creation time, then id", () => {
  const select = staffRowSelect({ where, pick: "first" });
  const newestFirst = [{ createdAt: "desc" }, { id: "desc" }];
  expect(select.rescheduleRequests).toMatchObject({
    take: 1,
    orderBy: newestFirst,
  });
  expect(select.payments).toMatchObject({ take: 1, orderBy: newestFirst });
});
