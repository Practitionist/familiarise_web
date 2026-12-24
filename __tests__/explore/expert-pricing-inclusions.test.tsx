/**
 * The public pricing panel names a plan by its own title, and lists what it
 * includes only from `whatsIncluded`: a plan that lists nothing shows no list,
 * and no feature is asserted from its length.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

interface Option {
  id: string;
  title: string;
  description: string;
  features?: string[];
}
// The toggle prints each option's words and feature list as the panel hands them over.
vi.mock(
  "@/app/explore/experts/[consultantId]/components/ConsultationPricingToggle",
  () => ({
    __esModule: true,
    default: ({ consultationOptions }: { consultationOptions: Option[] }) => (
      <ul>
        {consultationOptions.map((option) => (
          <li key={option.id}>
            <span data-testid={`title-${option.id}`}>{option.title}</span>
            <span data-testid={`about-${option.id}`}>{option.description}</span>
            <span data-testid={`features-${option.id}`}>
              {(option.features ?? []).join(" | ")}
            </span>
          </li>
        ))}
      </ul>
    ),
  }),
);
vi.mock(
  "@/app/explore/experts/[consultantId]/components/SubscriptionPricingToggle",
  () => ({
    __esModule: true,
    default: ({ autoOpenTrial }: { autoOpenTrial?: boolean }) => (
      <p>{autoOpenTrial ? "trial asked for" : "no trial asked for"}</p>
    ),
  }),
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
  subtitle: null as string | null,
  description: null,
  durationInHours,
  pricePaise: 100_000 * durationInHours,
  whatsIncluded,
  learningOutcomes: [],
  targetAudience: [],
  language: "English",
  level: "BEGINNER",
});

const mentorship = {
  id: "m1",
  title: "Mentorship",
  subtitle: null,
  pricePaise: 500_000,
  durationInMonths: 1,
  durationInWeeks: 4,
  totalSessions: 4,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  emailSupport: "WEEKLY",
};

function panel(
  plans: ReturnType<typeof plan>[],
  mentorshipPlans: (typeof mentorship)[] = [],
  autoOpenTrial?: boolean,
) {
  const details = {
    consultationPlans: plans,
    mentorshipPlans,
    isAcceptingRequests: true,
    bookingMode: "INSTANT",
  } as unknown as ConsultantDetailData;
  return render(
    <ExpertPricing
      userDetails={{ image: null }}
      consultantDetails={details}
      handleConsultationBooking={vi.fn()}
      handleSubscriptionBooking={vi.fn(async () => undefined)}
      displayZone={{
        zone: "UTC",
        usingDeviceZone: false,
        canSwitch: false,
        toggle: () => undefined,
      }}
      autoOpenTrial={autoOpenTrial}
      activeServiceTab={
        mentorshipPlans.length > 0 ? "mentorship" : "consultation"
      }
      onServiceTabChange={vi.fn()}
      selectedConsultationPlanId={plans[0]?.id ?? ""}
      onSelectConsultationPlanId={vi.fn()}
      selectedMentorshipPlanId=""
      onSelectMentorshipPlanId={vi.fn()}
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

it("names two plans of one length by their titles, with the length under each", () => {
  panel([
    { ...plan("basic", 1, []), title: "Basic Consultation" },
    {
      ...plan("deep", 1, []),
      title: "Career review",
      subtitle: "Bring your CV",
    },
  ]);
  expect(screen.getByTestId("title-basic").textContent).toBe(
    "Basic Consultation",
  );
  expect(screen.getByTestId("title-deep").textContent).toBe("Career review");
  expect(screen.getByTestId("about-basic").textContent).toBe(
    "1 Hour consultation",
  );
  expect(screen.getByTestId("about-deep").textContent).toBe(
    "1 Hour · Bring your CV",
  );
});

it.each([
  ["mentorship only", []],
  ["both kinds of plan", [plan("one", 1, [])]],
])(
  "a trial link reaches the mentorship panel of an expert with %s",
  (_what, plans) => {
    panel(plans, [mentorship], true);
    expect(screen.getByText("trial asked for")).toBeTruthy();
  },
);
