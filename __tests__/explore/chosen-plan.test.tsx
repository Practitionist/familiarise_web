/**
 * The Plans section of an expert's profile: the one plan chosen in the booking
 * panel, with what the plan itself lists.
 */
import { beforeAll, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import {
  ChosenPlan,
  type ChosenConsultationPlan,
  type ChosenMentorshipPlan,
  type ChosenPlanProps,
} from "@/app/explore/experts/[expertId]/components/ChosenPlan";

// The price provider's media queries.
beforeAll(() => {
  window.matchMedia = () =>
    ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList;
});

const consultation = (
  id: string,
  over: Partial<ChosenConsultationPlan> = {},
): ChosenConsultationPlan => ({
  id,
  title: `Call ${id}`,
  pricePaise: 100_000,
  durationInHours: 1,
  ...over,
});
const mentorship = (
  id: string,
  over: Partial<ChosenMentorshipPlan> = {},
): ChosenMentorshipPlan => ({
  id,
  title: `Mentorship ${id}`,
  pricePaise: 900_000,
  durationInMonths: 3,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 12,
  ...over,
});

function show(over: Partial<ChosenPlanProps> = {}) {
  return render(
    <ChosenPlan
      consultationPlans={[consultation("c1"), consultation("c2")]}
      mentorshipPlans={[mentorship("m1")]}
      kind="consultation"
      planId="c1"
      {...over}
    />,
  );
}
const section = () => within(screen.getByRole("region", { name: "Plans" }));
const items = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

it("renders nothing when the expert has no one-to-one plan", () => {
  const { container } = show({
    consultationPlans: [],
    mentorshipPlans: [],
    planId: "",
  });
  expect(container).toBeEmptyDOMElement();
});

it("shows the chosen plan alone, with its length and price and no choice of its own", () => {
  show({ planId: "c2" });
  expect(
    section()
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent),
  ).toEqual(["Call c2"]);
  expect(section().getByText("Selected")).toBeInTheDocument();
  expect(section().getByText("One-to-one · 1 hour")).toBeInTheDocument();
  expect(section().getByText(/₹/)).toBeInTheDocument();
  expect(section().queryByRole("button")).toBeNull();
  expect(section().queryByRole("radio")).toBeNull();
  expect(
    section().getByRole("link", { name: "View full details" }),
  ).toHaveAttribute("href", "/explore/programs/plans/consultations/c2");
});

it("shows a mentorship with its trial and links to its own page", () => {
  show({
    kind: "mentorship",
    planId: "m1",
    mentorshipPlans: [
      mentorship("m1", { trialEnabled: true, trialDurationMinutes: 20 }),
    ],
  });
  expect(
    section().getByText("Mentorship · 3 months · 12 sessions"),
  ).toBeInTheDocument();
  expect(section().getByText("Free, 20 min")).toBeInTheDocument();
  expect(
    section().getByRole("link", { name: "View full details" }),
  ).toHaveAttribute("href", "/explore/programs/plans/mentorships/m1");
});

it("shows four outcomes and inclusions, then the count of the rest", () => {
  show({
    consultationPlans: [
      consultation("c1", {
        learningOutcomes: items(6, "Outcome"),
        whatsIncluded: items(4, "Inclusion"),
        targetAudience: ["Junior engineers"],
      }),
    ],
  });
  expect(section().getByText("Outcome 4")).toBeInTheDocument();
  expect(section().queryByText("Outcome 5")).toBeNull();
  expect(section().getByText("Inclusion 4")).toBeInTheDocument();
  expect(section().getByText("Junior engineers")).toBeInTheDocument();
  expect(
    section()
      .getAllByRole("link", { name: /more$/ })
      .map((link) => link.textContent),
  ).toEqual(["+2 more"]);
});

it("previews the first four roadmap sessions", () => {
  show({
    kind: "mentorship",
    planId: "m1",
    mentorshipPlans: [
      mentorship("m1", {
        mentorshipContents: [1, 2, 3, 4, 5, 6].map((order) => ({
          id: `mc${order}`,
          title: `Module ${order}`,
          order,
        })),
      }),
    ],
  });
  expect(section().getByText("Roadmap (6 sessions)")).toBeInTheDocument();
  expect(section().queryByText("Module 5")).toBeNull();
  expect(
    section().getByRole("link", { name: "+2 more sessions", hidden: true }),
  ).toBeInTheDocument();
});

it("omits every block the plan has no data for", () => {
  show({
    consultationPlans: [
      consultation("c1", {
        description: "  ",
        learningOutcomes: [" "],
        whatsIncluded: [],
      }),
    ],
    mentorshipPlans: [],
  });
  for (const heading of [
    "Who it’s for",
    "What you’ll get out of it",
    "What’s included",
  ]) {
    expect(screen.queryByText(heading)).toBeNull();
  }
  // One plan needs no advice on switching.
  expect(screen.queryByText(/another plan/)).toBeNull();
});

it("tops the box with the plan's own picture, and leaves no gap for a plan without one", () => {
  const plans = [
    consultation("c1", { imageUrl: "https://cdn.example/one.webp" }),
    consultation("c2", { imageUrl: null }),
  ];
  const { container, rerender } = show({ consultationPlans: plans });
  const picture = container.querySelector("img");
  expect(picture?.getAttribute("src")).toContain("one.webp");
  expect(picture).toHaveAttribute("alt", "");
  rerender(
    <ChosenPlan
      consultationPlans={plans}
      mentorshipPlans={[]}
      kind="consultation"
      planId="c2"
    />,
  );
  expect(section().getByText("Call c2")).toBeInTheDocument();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[class*='aspect-']")).toBeNull();
});
