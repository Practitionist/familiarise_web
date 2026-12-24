/**
 * The public profile names a plan by its own title, and lists what it includes
 * only from `whatsIncluded`, in the Plans section: a plan that lists nothing
 * shows no list, and no feature is asserted from its length.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

interface Option {
  id: string;
  title: string;
  description: string;
  durationInHours?: number;
}
// The toggle prints each option's words and length as the panel hands them over.
vi.mock(
  "@/app/explore/experts/[expertId]/components/ConsultationPricingToggle",
  () => ({
    __esModule: true,
    default: ({ consultationOptions }: { consultationOptions: Option[] }) => (
      <ul>
        {consultationOptions.map((option) => (
          <li key={option.id}>
            <span data-testid={`title-${option.id}`}>{option.title}</span>
            <span data-testid={`about-${option.id}`}>{option.description}</span>
            <span data-testid={`hours-${option.id}`}>
              {option.durationInHours}
            </span>
          </li>
        ))}
      </ul>
    ),
  }),
);
vi.mock(
  "@/app/explore/experts/[expertId]/components/MentorshipPricingToggle",
  () => ({
    __esModule: true,
    default: ({ autoOpenTrial }: { autoOpenTrial?: boolean }) => (
      <p>{autoOpenTrial ? "trial asked for" : "no trial asked for"}</p>
    ),
  }),
);

import { ExpertPricing } from "@/app/explore/experts/[expertId]/components/ExpertPricing";
import { PlanDetailsSnapshot } from "@/app/explore/experts/[expertId]/components/PlanDetailsSnapshot";
import type { ExpertDetailData } from "@/app/explore/experts/[expertId]/types";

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

// A phone-width screen: the panel's sticky offset is not measured.
beforeAll(() => {
  window.matchMedia = () =>
    ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }) as unknown as MediaQueryList;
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
  } as unknown as ExpertDetailData;
  return render(
    <>
      <PlanDetailsSnapshot
        consultationPlans={details.consultationPlans}
        mentorshipPlans={[]}
        activeServiceTab="consultation"
        selectedConsultationPlanId={plans[0]?.id ?? ""}
        selectedMentorshipPlanId=""
      />
      <ExpertPricing
        userDetails={{ image: null }}
        expertDetails={details}
        handleConsultationBooking={vi.fn()}
        handleMentorshipBooking={vi.fn(async () => undefined)}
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
      />
    </>,
  );
}

it.each([1, 2, 3, 4])(
  "lists nothing for a %i-hour plan that lists no inclusions",
  (hours) => {
    const { container } = panel([plan("bare", hours, [])]);
    expect(screen.queryByText("What's included")).toBeNull();
    // The only list item left is the mocked picker's one option.
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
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
  const list = screen.getByText("What's included").nextElementSibling;
  expect(Array.from(list?.children ?? [], (item) => item.textContent)).toEqual([
    "A written action plan",
    "Notes after the call",
  ]);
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
  expect(screen.getByTestId("hours-basic").textContent).toBe("1");
  expect(screen.getByTestId("hours-deep").textContent).toBe("1");
  expect(screen.getByTestId("about-basic").textContent).toBe("");
  expect(screen.getByTestId("about-deep").textContent).toBe("Bring your CV");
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
