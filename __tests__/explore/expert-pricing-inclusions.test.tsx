/**
 * The public pricing panel lists what a consultation plan includes only from
 * the plan's own `whatsIncluded`: a plan that lists nothing shows no list, and
 * no feature is asserted from its length.
 */
import { render, screen } from "@testing-library/react";

interface Option {
  id: string;
  features?: string[];
}
// The toggle prints each option's feature list as the panel hands it over.
jest.mock(
  "@/app/explore/experts/[consultantId]/components/ConsultationPricingToggle",
  () => ({
    __esModule: true,
    default: ({ consultationOptions }: { consultationOptions: Option[] }) => (
      <ul>
        {consultationOptions.map((option) => (
          <li key={option.id} data-testid={`features-${option.id}`}>
            {(option.features ?? []).join(" | ")}
          </li>
        ))}
      </ul>
    ),
  }),
);
jest.mock(
  "@/app/explore/experts/[consultantId]/components/SubscriptionPricingToggle",
  () => ({ __esModule: true, default: () => null }),
);

import { ExpertPricing } from "@/app/explore/experts/[consultantId]/components/ExpertPricing";
import type { ConsultantDetailData } from "@/app/explore/experts/[consultantId]/types";

const plan = (
  id: string,
  durationInHours: number,
  whatsIncluded: string[],
) => ({
  id,
  title: `Plan ${id}`,
  subtitle: null,
  description: null,
  durationInHours,
  pricePaise: 100_000 * durationInHours,
  whatsIncluded,
  learningOutcomes: [],
  targetAudience: [],
  language: "English",
  level: "BEGINNER",
});

function panel(plans: ReturnType<typeof plan>[]) {
  const details = {
    consultationPlans: plans,
    mentorshipPlans: [],
    isAcceptingRequests: true,
    bookingMode: "INSTANT",
  } as unknown as ConsultantDetailData;
  return render(
    <ExpertPricing
      userDetails={{ image: null }}
      consultantDetails={details}
      handleConsultationBooking={jest.fn()}
      handleSubscriptionBooking={jest.fn(async () => undefined)}
      displayZone={{
        zone: "UTC",
        usingDeviceZone: false,
        canSwitch: false,
        toggle: () => undefined,
      }}
      activeServiceTab="consultation"
      onServiceTabChange={jest.fn()}
      selectedConsultationPlanId={plans[0].id}
      onSelectConsultationPlanId={jest.fn()}
      selectedMentorshipPlanId=""
      onSelectMentorshipPlanId={jest.fn()}
    />,
  );
}

it.each([1, 2, 3, 4])(
  "lists nothing for a %i-hour plan that lists no inclusions",
  (hours) => {
    const { container } = panel([plan("bare", hours, [])]);
    expect(screen.getByTestId("features-bare").textContent).toBe("");
    for (const invented of [
      "Document verification",
      "1 on 1 call",
      "Extended chat facility",
      "Priority support",
    ]) {
      expect(container.textContent).not.toContain(invented);
    }
  },
);

it("lists exactly what the plan lists", () => {
  panel([plan("listed", 1, ["A written action plan", "Notes after the call"])]);
  expect(screen.getByTestId("features-listed").textContent).toBe(
    "A written action plan | Notes after the call",
  );
});
