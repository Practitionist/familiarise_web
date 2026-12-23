/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { eventCheckoutKey } from "@/utils/appointmentlock";
import { getAppointmentTypeAndPlan } from "@/app/dashboard/consultant/[consultantId]/utils/appointmentHelpers";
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

describe("copy that prints a stored type keeps the buyer word", () => {
  it("names a mentorship booking Subscription until the wording sweep", () => {
    const appointment = {
      appointmentType: "MENTORSHIP",
      mentorship: { mentorshipPlan: { title: "Interview prep" } },
    };
    expect(getAppointmentTypeAndPlan(appointment as never)).toBe(
      "Subscription - Interview prep",
    );
    expect(planTypeTitle("MENTORSHIP")).toBe("Subscription");
    expect(planTypeWord("MENTORSHIP")).toBe("subscription");
    expect(planTypeTitle("CONSULTATION")).toBe("Consultation");
    expect(planTypeWord("WEBINAR")).toBe("webinar");
  });
});
