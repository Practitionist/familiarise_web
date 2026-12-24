/**
 * @vitest-environment node
 */

/**
 * The by-user events list queries the first persona's profile (expert first),
 * as GET /api/user/[id] returns it, never the profile the role value names.
 */

import { describe, expect, it } from "vitest";
import { eventsQueryForUser } from "@/hooks/useEvents";

// The relations lib/data/user-details.ts selects, as the route returns them.
const user = (expert: string | null, learner: string | null) => ({
  id: "u1",
  role: "LEARNER",
  expertProfile: expert ? { id: expert, verificationStatus: "VERIFIED" } : null,
  learnerProfile: learner ? { id: learner } : null,
});

describe("eventsQueryForUser", () => {
  it.each([
    ["cp-1", "ce-1", "expertProfileId=cp-1"],
    [null, "ce-1", "learnerProfileId=ce-1"],
    ["cp-1", null, "expertProfileId=cp-1"],
    [null, null, null],
  ])("expert %s, learner %s → %s", (expert, learner, query) => {
    expect(eventsQueryForUser(user(expert, learner))).toBe(query);
  });
});
