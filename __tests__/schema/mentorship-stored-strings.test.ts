/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { eventCheckoutKey } from "@/utils/appointmentlock";
import { homeRowLabels } from "@/app/dashboard/expert/[expertId]/utils/appointmentHelpers";
import { planTypeTitle, planTypeWord } from "@/lib/labels/plan-labels";

describe("strings that outlive a deploy keep the old spelling", () => {
  it("the event-checkout mutex key is the one an old build takes", () => {
    const oldBuildKey = (type: string, id: string) =>
      `event-checkout:${type}:${id}`;
    expect(eventCheckoutKey("MENTORSHIP", "plan1")).toBe(
      oldBuildKey("SUBSCRIPTION", "plan1"),
    );
    for (const type of ["CONSULTATION", "WEBINAR", "CLASS"]) {
      expect(eventCheckoutKey(type, "x")).toBe(oldBuildKey(type, "x"));
    }
  });
});

describe("copy that prints a stored type uses the buyer word", () => {
  it("names a mentorship booking Mentorship", () => {
    const appointment = {
      appointmentType: "MENTORSHIP",
      mentorship: { mentorshipPlan: { title: "Interview prep" } },
    };
    expect(homeRowLabels(appointment as never, "cp_1")).toMatchObject({
      title: "Interview prep",
      kind: "Mentorship",
    });
    expect(planTypeTitle("MENTORSHIP")).toBe("Mentorship");
    expect(planTypeWord("MENTORSHIP")).toBe("mentorship");
    expect(planTypeTitle("CONSULTATION")).toBe("Consultation");
    expect(planTypeWord("WEBINAR")).toBe("webinar");
  });
});
