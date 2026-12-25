/** @vitest-environment node */
/** Home asks a removed learner for their side while support reviews the removal. */
import { expect, it } from "vitest";
import { deriveLearnerActionItems } from "@/lib/dashboard/action-items";

it("lists an open conduct removal case under Needs you, linking the case", () => {
  const items = deriveLearnerActionItems({
    basePath: "/dashboard/learner/ce-1",
    removalReviews: [{ caseId: "case-1", title: "Beginner Class" }],
  });
  expect(items).toEqual([
    expect.objectContaining({
      key: "removal-review:case-1",
      ctaHref: "/dashboard/learner/ce-1/support/requests/c_case-1",
    }),
  ]);
});
