/**
 * Imported for its effect, ahead of the module under test: a held 1:1 being
 * confirmed has its time locked. The locks themselves are pinned on real
 * Postgres (`one-learner-two-experts.db.test.ts`).
 */
import { vi } from "vitest";
vi.mock("../../lib/booking/held-times", () => ({
  readHeldTimes: vi.fn(async function () {
    return { sessions: [], experts: [], learners: [] };
  }),
  coversSessions: () => true,
}));
