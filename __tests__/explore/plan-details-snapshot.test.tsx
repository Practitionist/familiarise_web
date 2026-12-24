/**
 * The expert profile's Plans section: it follows the booking panel's choice
 * and has no picker or price of its own, shows only the plan's own fields in
 * short lists ending "+N more", leaves who-it's-for, prerequisites and
 * materials to the plan page, and renders nothing for an expert with no 1:1 plan.
 */

import { expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";

import {
  PlanDetailsSnapshot,
  type PlanDetailsSnapshotProps,
  type SnapshotConsultationPlan,
  type SnapshotMentorshipPlan,
} from "@/app/explore/experts/[expertId]/components/PlanDetailsSnapshot";

const consultation = (
  id: string,
  over: Partial<SnapshotConsultationPlan> = {},
): SnapshotConsultationPlan => ({
  id,
  title: `Consultation ${id}`,
  durationInHours: 1,
  ...over,
});

const mentorship = (
  id: string,
  over: Partial<SnapshotMentorshipPlan> = {},
): SnapshotMentorshipPlan => ({
  id,
  title: `Mentorship ${id}`,
  durationInMonths: 3,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 12,
  ...over,
});

function renderSnapshot(over: Partial<PlanDetailsSnapshotProps> = {}) {
  const props: PlanDetailsSnapshotProps = {
    consultationPlans: [consultation("c1"), consultation("c2")],
    mentorshipPlans: [mentorship("m1")],
    activeServiceTab: "consultation",
    selectedConsultationPlanId: "c1",
    selectedMentorshipPlanId: "m1",
    ...over,
  };
  return render(<PlanDetailsSnapshot {...props} />);
}

const section = () => within(screen.getByRole("region", { name: "Plans" }));
const detailsLink = () =>
  screen.getByRole("link", { name: /View full details/ });
const items = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

it("renders nothing when the expert has no 1:1 plan", () => {
  const { container } = renderSnapshot({
    consultationPlans: [],
    mentorshipPlans: [],
    selectedConsultationPlanId: "",
    selectedMentorshipPlanId: "",
  });
  expect(container).toBeEmptyDOMElement();
});

it("has no picker and no price of its own", () => {
  renderSnapshot({
    consultationPlans: [consultation("c1"), consultation("c2")],
  });
  expect(section().queryAllByRole("button")).toHaveLength(0);
  expect(section().queryByRole("radio")).toBeNull();
  expect(section().queryByRole("group")).toBeNull();
  expect(section().queryByText(/₹/)).toBeNull();
});

it("shows the plan the booking panel chose, with its kind and subtitle", () => {
  renderSnapshot({
    activeServiceTab: "mentorship",
    mentorshipPlans: [
      mentorship("m1"),
      mentorship("m2", { subtitle: "For seniors", trialEnabled: true }),
    ],
    selectedMentorshipPlanId: "m2",
  });
  expect(
    section().getByRole("heading", { level: 3, name: "Mentorship m2" }),
  ).toBeInTheDocument();
  expect(section().getByText("For seniors")).toBeInTheDocument();
  expect(section().getByText("Mentorship")).toBeInTheDocument();
  expect(section().getByText("Trial available")).toBeInTheDocument();
});

it("links View full details to the selected plan's page", () => {
  renderSnapshot({ selectedConsultationPlanId: "c2" });
  expect(detailsLink()).toHaveAttribute(
    "href",
    "/explore/programs/plans/consultations/c2",
  );
});

it("links a mentorship plan to the mentorships page", () => {
  renderSnapshot({ activeServiceTab: "mentorship" });
  expect(detailsLink()).toHaveAttribute(
    "href",
    "/explore/programs/plans/mentorships/m1",
  );
});

it("falls back to the plan kind the expert sells when the tab has none", () => {
  renderSnapshot({ consultationPlans: [], activeServiceTab: "consultation" });
  expect(
    screen.getByRole("heading", { name: "Mentorship m1" }),
  ).toBeInTheDocument();
});

it("shows the consultation facts row with the shared labels", () => {
  renderSnapshot({
    consultationPlans: [
      consultation("c1", { level: "BEGINNER", language: "Hindi" }),
    ],
  });
  const terms = section()
    .getAllByRole("term")
    .map((term) => term.textContent);
  expect(terms).toEqual(["Duration", "Format", "Level", "Language"]);
  expect(section().getByText("1:1 video call")).toBeInTheDocument();
});

it("shows four outcomes and inclusions, then a +N more link to the plan page", () => {
  renderSnapshot({
    consultationPlans: [
      consultation("c1", {
        learningOutcomes: items(6, "Outcome"),
        whatsIncluded: items(5, "Inclusion"),
      }),
    ],
  });
  expect(section().getByText("Outcome 4")).toBeInTheDocument();
  expect(section().queryByText("Outcome 5")).toBeNull();
  expect(section().getByText("Inclusion 4")).toBeInTheDocument();
  expect(section().queryByText("Inclusion 5")).toBeNull();
  expect(section().getByRole("link", { name: "+2 more" })).toHaveAttribute(
    "href",
    "/explore/programs/plans/consultations/c1",
  );
  expect(section().getByRole("link", { name: "+1 more" })).toBeInTheDocument();
});

it("shows exactly four items with no +N more", () => {
  renderSnapshot({
    consultationPlans: [
      consultation("c1", { learningOutcomes: items(4, "Outcome") }),
    ],
  });
  expect(section().getByText("Outcome 4")).toBeInTheDocument();
  expect(section().queryByText(/more/)).toBeNull();
});

it("previews the first four roadmap sessions, then +N more sessions", () => {
  renderSnapshot({
    activeServiceTab: "mentorship",
    mentorshipPlans: [
      mentorship("m1", {
        mentorshipContents: [1, 2, 3, 4, 5, 6].map((order) => ({
          id: `mc${order}`,
          title: `Module ${order}`,
          order,
          hoursAllotted: 1,
        })),
      }),
    ],
  });
  expect(section().getByText("Roadmap (6 sessions)")).toBeInTheDocument();
  expect(section().getByText("Module 4")).toBeInTheDocument();
  expect(section().queryByText("Module 5")).toBeNull();
  expect(
    section().getByRole("link", { name: "+2 more sessions" }),
  ).toHaveAttribute("href", "/explore/programs/plans/mentorships/m1");
});

it("leaves who it's for, prerequisites and materials to the plan page", () => {
  const plan = {
    ...consultation("c1"),
    targetAudience: ["Junior engineers"],
    prerequisites: "Know some SQL",
    materialProvided: "A workbook",
  };
  renderSnapshot({ consultationPlans: [plan] });
  expect(screen.queryByText("Who it's for")).toBeNull();
  expect(screen.queryByText("Junior engineers")).toBeNull();
  expect(screen.queryByText("Prerequisites")).toBeNull();
  expect(screen.queryByText("Know some SQL")).toBeNull();
  expect(screen.queryByText("Materials")).toBeNull();
  expect(screen.queryByText("A workbook")).toBeNull();
});

it("omits every block the plan has no data for, and invents none", () => {
  renderSnapshot({
    consultationPlans: [
      consultation("c1", {
        description: "  ",
        learningOutcomes: [" "],
        whatsIncluded: [],
      }),
    ],
  });
  expect(screen.queryByText("What’s included")).toBeNull();
  expect(screen.queryByText("What you’ll get out of it")).toBeNull();
  expect(screen.queryByText(/Roadmap/)).toBeNull();
  expect(screen.queryByText(/document/i)).toBeNull();
  expect(screen.queryByText(/priority/i)).toBeNull();
  // The header, the facts row and the link remain.
  expect(detailsLink()).toBeInTheDocument();
});
