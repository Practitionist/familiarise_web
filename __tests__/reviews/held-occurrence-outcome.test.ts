/**
 * @vitest-environment node
 */

// A forfeit (LEARNER_ABSENT, COMPLETED) needs you in Stream's settled record of
// the call, and the no-attendance arm only admits sessions nobody could record.
import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { heldOccurrence } from "@/lib/reviews";

it("a LEARNER_ABSENT consultee is not eligible; an offline session is", () => {
  const [attended, unrecorded, ...rest] = heldOccurrence("consultee-1").OR;
  expect(attended).toEqual({
    meeting: { attendanceSettledAt: { not: null } },
    presences: { some: { userId: "consultee-1" } },
  });
  expect(rest).toEqual([]);
  expect(unrecorded).toEqual({
    completionStatus: "UNVERIFIED",
    OR: [{ outcome: null }, { outcome: { in: ["OFFLINE", "INCONCLUSIVE"] } }],
  });
});
