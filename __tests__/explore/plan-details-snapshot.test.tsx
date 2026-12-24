/**
 * The expert profile's plan switcher: it shows only the plan's own fields,
 * reports tab and plan choices to the page, links each plan to its detail
 * page, and renders nothing for an expert with no 1:1 plan.
 */

import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPrice: (paise: number) => `₹${paise}` }),
}));

import {
  PlanDetailsSnapshot,
  type PlanDetailsSnapshotProps,
  type SnapshotConsultationPlan,
  type SnapshotMentorshipPlan,
} from "@/app/explore/experts/[consultantId]/components/PlanDetailsSnapshot";

const consultation = (
  id: string,
  over: Partial<SnapshotConsultationPlan> = {},
): SnapshotConsultationPlan => ({
  id,
  title: `Consultation ${id}`,
  pricePaise: 1000,
  durationInHours: 1,
  ...over,
});

const mentorship = (
  id: string,
  over: Partial<SnapshotMentorshipPlan> = {},
): SnapshotMentorshipPlan => ({
  id,
  title: `Mentorship ${id}`,
  pricePaise: 9000,
  durationInMonths: 3,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 12,
  ...over,
});

const handlers = () => ({
  onServiceTabChange: vi.fn(),
  onSelectConsultationPlanId: vi.fn(),
  onSelectMentorshipPlanId: vi.fn(),
});

function renderSnapshot(over: Partial<PlanDetailsSnapshotProps> = {}) {
  const props: PlanDetailsSnapshotProps = {
    consultationPlans: [consultation("c1"), consultation("c2")],
    mentorshipPlans: [mentorship("m1")],
    activeServiceTab: "consultation",
    selectedConsultationPlanId: "c1",
    selectedMentorshipPlanId: "m1",
    ...handlers(),
    ...over,
  };
  render(<PlanDetailsSnapshot {...props} />);
  return props;
}

const detailsLink = () =>
  screen.getByRole("link", { name: /View full details/ });

it("renders nothing when the expert has no 1:1 plan", () => {
  const { container } = render(
    <PlanDetailsSnapshot
      consultationPlans={[]}
      mentorshipPlans={[]}
      activeServiceTab="consultation"
      selectedConsultationPlanId=""
      selectedMentorshipPlanId=""
      {...handlers()}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("reports a tab switch and a plan chip to the page", () => {
  const props = renderSnapshot();
  fireEvent.click(screen.getByRole("button", { name: "Mentorship" }));
  expect(props.onServiceTabChange).toHaveBeenCalledWith("mentorship");
  fireEvent.click(
    screen.getByRole("button", { name: "1 hour · Consultation c2" }),
  );
  expect(props.onSelectConsultationPlanId).toHaveBeenCalledWith("c2");
  expect(
    screen.getByRole("button", { name: "1 hour · Consultation c1" }),
  ).toHaveAttribute("aria-pressed", "true");
});

it("shows the selected mentorship plan and reports its chips", () => {
  const props = renderSnapshot({
    activeServiceTab: "mentorship",
    mentorshipPlans: [
      mentorship("m1"),
      mentorship("m2", { durationInMonths: 6 }),
    ],
    selectedMentorshipPlanId: "m2",
  });
  expect(
    screen.getByRole("heading", { name: "Mentorship m2" }),
  ).toBeInTheDocument();
  fireEvent.click(
    screen.getByRole("button", { name: "3 months · Mentorship m1" }),
  );
  expect(props.onSelectMentorshipPlanId).toHaveBeenCalledWith("m1");
});

it("links View full details to the selected plan's page", () => {
  renderSnapshot({ selectedConsultationPlanId: "c2" });
  expect(detailsLink()).toHaveAttribute(
    "href",
    "/explore/programs/plans/consultations/c2",
  );
});

it("links a mentorship plan to the subscriptions page", () => {
  renderSnapshot({ activeServiceTab: "mentorship" });
  expect(detailsLink()).toHaveAttribute(
    "href",
    "/explore/programs/plans/subscriptions/m1",
  );
});

it("falls back to the plan kind the expert sells when the tab has none", () => {
  renderSnapshot({ consultationPlans: [], activeServiceTab: "consultation" });
  expect(
    screen.getByRole("heading", { name: "Mentorship m1" }),
  ).toBeInTheDocument();
  // One kind and one plan: nothing to switch between.
  expect(screen.queryByRole("group", { name: "Plan type" })).toBeNull();
});

it("invents no inclusions, outcomes or audience for a plan that has none", () => {
  renderSnapshot({ consultationPlans: [consultation("c1")] });
  expect(screen.queryByText("What's included")).toBeNull();
  expect(screen.queryByText("What you'll get out of it")).toBeNull();
  expect(screen.queryByText("Who it's for")).toBeNull();
  expect(screen.queryByText(/document/i)).toBeNull();
  expect(screen.queryByText(/priority/i)).toBeNull();
});

it("lists the plan's own inclusions and its roadmap", () => {
  renderSnapshot({
    activeServiceTab: "mentorship",
    mentorshipPlans: [
      mentorship("m1", {
        whatsIncluded: ["Weekly code review"],
        targetAudience: ["Junior engineers"],
        mentorshipContents: [1, 2, 3, 4, 5].map((order) => ({
          id: `mc${order}`,
          title: `Module ${order}`,
          order,
          hoursAllotted: 1,
        })),
      }),
    ],
  });
  expect(screen.getByText("Weekly code review")).toBeInTheDocument();
  expect(screen.getByText("Junior engineers")).toBeInTheDocument();
  expect(screen.getByText("Module 4")).toBeInTheDocument();
  expect(screen.queryByText("Module 5")).toBeNull();
  expect(
    screen.getByRole("link", { name: "+1 more on the plan page" }),
  ).toHaveAttribute("href", "/explore/programs/plans/subscriptions/m1");
});
