/**
 * The Plans section of an expert's profile: a row per one-to-one plan that
 * opens to what the plan itself lists, with the button that chooses it.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  PlanRows,
  type ConsultationRowPlan,
  type MentorshipRowPlan,
  type PlanRowsProps,
} from "@/app/explore/experts/[expertId]/components/PlanRows";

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
  over: Partial<ConsultationRowPlan> = {},
): ConsultationRowPlan => ({
  id,
  title: `Call ${id}`,
  pricePaise: 100_000,
  durationInHours: 1,
  ...over,
});
const mentorship = (
  id: string,
  over: Partial<MentorshipRowPlan> = {},
): MentorshipRowPlan => ({
  id,
  title: `Mentorship ${id}`,
  pricePaise: 900_000,
  durationInMonths: 3,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 12,
  ...over,
});

const onChoose = vi.fn();
const props = (over: Partial<PlanRowsProps> = {}): PlanRowsProps => ({
  consultationPlans: [consultation("c1"), consultation("c2")],
  mentorshipPlans: [mentorship("m1")],
  chosenPlanId: "c1",
  onChoose,
  ...over,
});
function row(title: string) {
  const details = screen
    .getByRole("heading", { level: 3, name: title })
    .closest("details");
  if (!details) throw new Error(`no row for ${title}`);
  return details;
}
const opened = (titles: string[]) => titles.filter((title) => row(title).open);
const ALL = ["Call c1", "Call c2", "Mentorship m1"];
const items = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

it("renders nothing when the expert has no one-to-one plan", () => {
  const { container } = render(
    <PlanRows {...props({ consultationPlans: [], mentorshipPlans: [] })} />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("gives every plan a row with its length and price, the chosen one open", () => {
  render(<PlanRows {...props()} />);
  expect(opened(ALL)).toEqual(["Call c1"]);
  expect(within(row("Call c1")).getByText("One-to-one · 1 hour")).toBeVisible();
  expect(row("Mentorship m1").querySelector("summary")).toHaveTextContent(
    "Mentorship · 3 months · 12 sessions",
  );
  for (const title of ALL) {
    expect(row(title).querySelector("summary")).toHaveTextContent("₹");
  }
});

it("reports the plan its button chooses, and nothing for the chosen one", () => {
  render(<PlanRows {...props()} />);
  fireEvent.click(screen.getByRole("button", { name: "Chosen Call c1" }));
  expect(onChoose).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Choose Mentorship m1", hidden: true }),
  );
  expect(onChoose).toHaveBeenCalledWith("mentorship", "m1");
});

it("opens a plan when it is chosen, and leaves the open ones open", () => {
  const { rerender } = render(<PlanRows {...props()} />);
  rerender(<PlanRows {...props({ chosenPlanId: "c2" })} />);
  expect(opened(ALL)).toEqual(["Call c1", "Call c2"]);
  expect(
    within(row("Call c2")).getByRole("button", { name: "Chosen Call c2" }),
  ).toHaveAttribute("aria-pressed", "true");
});

it("links each plan to its own page", () => {
  render(<PlanRows {...props()} />);
  const href = (title: string) =>
    within(row(title))
      .getByRole("link", { name: "View full details", hidden: true })
      .getAttribute("href");
  expect(href("Call c2")).toBe("/explore/programs/plans/consultations/c2");
  expect(href("Mentorship m1")).toBe("/explore/programs/plans/mentorships/m1");
});

it("shows the facts of a call and of a mentorship with a trial", () => {
  render(
    <PlanRows
      {...props({
        consultationPlans: [
          consultation("c1", { level: "BEGINNER", language: "Hindi" }),
        ],
        mentorshipPlans: [
          mentorship("m1", { trialEnabled: true, trialDurationMinutes: 20 }),
        ],
      })}
    />,
  );
  const terms = (title: string) =>
    Array.from(row(title).querySelectorAll("dt"), (term) => term.textContent);
  expect(terms("Call c1")).toEqual([
    "Duration",
    "Format",
    "Level",
    "Language",
    "Recording",
  ]);
  expect(terms("Mentorship m1")).toContain("Trial");
  expect(row("Mentorship m1")).toHaveTextContent("Free, 20 min");
});

it("shows four outcomes, inclusions and roadmap sessions, then the count of the rest", () => {
  render(
    <PlanRows
      {...props({
        consultationPlans: [
          consultation("c1", {
            learningOutcomes: items(6, "Outcome"),
            whatsIncluded: items(4, "Inclusion"),
            targetAudience: ["Junior engineers"],
          }),
        ],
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
      })}
    />,
  );
  expect(row("Call c1")).toHaveTextContent("Outcome 4");
  expect(row("Call c1")).not.toHaveTextContent("Outcome 5");
  expect(row("Call c1")).toHaveTextContent("Inclusion 4");
  expect(row("Call c1")).toHaveTextContent("Who it’s forJunior engineers");
  const more = within(row("Call c1")).getAllByRole("link", { name: /more$/ });
  expect(more.map((link) => link.textContent)).toEqual(["+2 more"]);
  expect(row("Mentorship m1")).toHaveTextContent("Roadmap (6 sessions)");
  expect(row("Mentorship m1")).not.toHaveTextContent("Module 5");
  expect(row("Mentorship m1")).toHaveTextContent("+2 more sessions");
});

it("omits every block the plan has no data for", () => {
  render(
    <PlanRows
      {...props({
        consultationPlans: [
          consultation("c1", {
            description: "  ",
            learningOutcomes: [" "],
            whatsIncluded: [],
          }),
        ],
        mentorshipPlans: [],
      })}
    />,
  );
  expect(screen.queryByText("What’s included")).toBeNull();
  expect(screen.queryByText("Who it’s for")).toBeNull();
  expect(screen.queryByText("What you’ll get out of it")).toBeNull();
  expect(screen.queryByText(/Roadmap/)).toBeNull();
  // One plan needs no advice on choosing, and promises nothing about mentorship.
  expect(screen.queryByText(/Open a plan/)).toBeNull();
  expect(screen.queryByText(/mentorship sessions refunded/)).toBeNull();
});
