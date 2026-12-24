/**
 * @vitest-environment node
 */

import { describe, expect, it } from "vitest";
import { personasOf } from "@/lib/auth/personas";

// customSession spreads the user row and maps each missing profile id to undefined.
const sessionUser = (
  expertProfileId: string | undefined,
  learnerProfileId: string | undefined,
) => ({
  id: "u1",
  role: "CONSULTANT",
  expertProfileId,
  learnerProfileId,
  staffProfileId: undefined,
  adminProfileId: undefined,
  orgWorkspaceProfileId: undefined,
});

describe("personasOf", () => {
  it.each([
    [undefined, undefined, []],
    ["cp-1", undefined, ["EXPERT"]],
    [undefined, "ce-1", ["LEARNER"]],
    ["cp-1", "ce-1", ["EXPERT", "LEARNER"]],
  ])("expert %s, learner %s → %j", (expert, learner, personas) => {
    expect(personasOf(sessionUser(expert, learner))).toEqual(personas);
  });
});
