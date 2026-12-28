/** Old `?tab=` links on My purchases open the same tab of the learner Library, when there is one. */
import { describe, expect, it } from "vitest";

import { attendedTabRedirect } from "@/lib/dashboard/library-tabs";

describe("attendedTabRedirect", () => {
  it.each(["recordings", "documents"])(
    "sends ?tab=%s to the learner Library, filters kept",
    (tab) => {
      expect(
        attendedTabRedirect({ tab, kind: "CLASS", q: "sql" }, "ce-1"),
      ).toBe(`/dashboard/learner/ce-1/library?tab=${tab}&kind=CLASS&q=sql`);
    },
  );

  it("stays on purchases without a learner profile or a session tab", () => {
    expect(attendedTabRedirect({ tab: "recordings" }, null)).toBeNull();
    expect(attendedTabRedirect({ tab: "purchases" }, "ce-1")).toBeNull();
    expect(attendedTabRedirect({ tab: "nonsense" }, "ce-1")).toBeNull();
    expect(attendedTabRedirect({}, "ce-1")).toBeNull();
  });
});
