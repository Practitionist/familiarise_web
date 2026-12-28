/**
 * A meter counts only what is within each person's allowance, and names the
 * rest as extra, the same on the list and on a program's page.
 */
import { expect, it } from "vitest";

import type { ListedProgram } from "@/app/dashboard/organization/[orgId]/programs/program-api";
import { usageOf } from "@/app/dashboard/organization/[orgId]/programs/program-words";
import { splitUse } from "@/lib/enterprise/program-usage";

it("splits a person's use at the allowance", () => {
  expect(splitUse(3, 2)).toEqual({ included: 2, extra: 1 });
  expect(splitUse(1, 2)).toEqual({ included: 1, extra: 0 });
  expect(splitUse(9, null)).toEqual({ included: 9, extra: 0 });
});

it("keeps extras out of a program's used figure", () => {
  const program = {
    type: "LICENSED_SEAT",
    creditPoolConfig: null,
    licensedSeatConfig: { coveredEngagementsPerCycle: 2 },
    utilization: {
      activeAssignments: 18,
      engagementsUsed: 31,
      consumedPaise: 0,
      extra: 4,
    },
  } as unknown as ListedProgram;

  expect(usageOf(program)).toEqual({
    used: 27,
    total: 36,
    label: "27 of 36 sessions, and 4 extra",
  });
});
