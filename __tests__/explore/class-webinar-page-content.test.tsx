/**
 * The class and webinar pages with a full, a partial and an almost empty plan:
 * a section and its menu entry show only when the plan has something for them,
 * and nothing is filled in for what is missing.
 */
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/explore/programs/plans/classes/plan-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));
vi.mock("next/image", () => ({ __esModule: true, default: () => null }));
vi.mock("@/components/marketing/font", () => ({
  hanken: { variable: "font-headline-variable" },
}));

import { ClassDetails } from "@/app/explore/programs/plans/classes/[classPlanId]/components/ClassDetails";
import { WebinarDetails } from "@/app/explore/programs/plans/webinars/[webinarPlanId]/components/WebinarDetails";

const bare = {
  id: "plan-1",
  title: "Plain plan",
  pricePaise: 120_000,
  maxParticipants: 10,
  level: null,
  language: null,
  imageUrl: null,
  publishedRating: null,
  ratedReviewerCount: 0,
  waitlistEnabled: false,
  topics: [],
  faqs: [],
  classContents: [],
  classes: [],
  webinars: [],
  collaborators: [],
  expertProfile: null,
  durationInMonths: 1,
  durationInHours: 1,
  sessionsPerWeek: 1,
  totalSessions: 4,
};

const contents = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `c-${i}`,
    title: `Topic ${i + 1}`,
    description: `Covers ${i + 1}`,
    order: i,
    sectionLabel: null,
  }));

const full = {
  ...bare,
  description: "What it is.",
  learningOutcomes: ["Draw it"],
  targetAudience: ["Engineers"],
  whatsIncluded: ["A reading list"],
  prerequisites: "Basic SQL",
  faqs: [{ id: "f", question: "Can I join late?", answer: "Sometimes." }],
  classContents: contents(40),
  expertProfile: {
    id: "ep-1",
    verificationStatus: "VERIFIED",
    headline: "Engineering manager",
    experience: 12,
    publishedRating: 4.9,
    ratedReviewerCount: 22,
    user: { name: "Karthik", image: null },
  },
};

const classPage = (plan: object) =>
  render(
    <ClassDetails
      plan={plan as never}
      enrolledAppointmentIds={[]}
      unfinishedSeats={[]}
      waitingAppointmentIds={[]}
      viewerUserId={null}
      profileZone="UTC"
    />,
  );

const webinarPage = (plan: object) =>
  render(
    <WebinarDetails
      plan={plan as never}
      nextSession={undefined}
      seatsTaken={0}
      instanceMaxParticipants={null}
      isRegistered={false}
      unfinishedSeat={null}
      isWaiting={false}
      viewerUserId={null}
    />,
  );

const headings = () =>
  screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

describe("the class page", () => {
  it("shows every section of a full plan", () => {
    classPage(full);
    expect(headings()).toEqual([
      "Join this class",
      "About this class",
      "What you’ll learn",
      "Who it’s for",
      "Batches and dates",
      "Course content",
      "What’s included",
      "Before you join",
      "Your teacher",
      "What do I get back?",
      "Questions",
    ]);
    expect(screen.getByText(/12 years’ experience · ★ 4.9/)).toBeTruthy();
  });

  it("shows one course entry at a time out of forty", () => {
    classPage(full);
    expect(screen.queryByRole("heading", { name: "Topic 40" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Part 40: Topic 40" }));
    expect(screen.getByRole("heading", { name: "Topic 40" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Topic 1" })).toBeNull();
  });

  it("needs no chooser for a single course entry", () => {
    classPage({ ...full, classContents: contents(1) });
    expect(screen.queryByRole("group", { name: /Choose a/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Topic 1" })).toBeTruthy();
  });

  it("quotes each refund step from the platform ladder", () => {
    classPage(full);
    const refunds = within(
      screen.getByRole("region", { name: "What do I get back?" }),
    );
    expect(refunds.getByText("100%")).toBeTruthy();
    fireEvent.click(refunds.getByRole("button", { name: "12 hours" }));
    expect(refunds.getByText("50%")).toBeTruthy();
    fireEvent.click(refunds.getByRole("button", { name: "1 hour" }));
    expect(refunds.getByText("0%")).toBeTruthy();
  });

  it("keeps a partly filled plan to what it has", () => {
    classPage({ ...bare, description: "Only this." });
    expect(headings()).toEqual([
      "Join this class",
      "About this class",
      "Batches and dates",
      "What do I get back?",
    ]);
  });

  it("fills nothing in for an almost empty, free plan", () => {
    classPage({ ...bare, pricePaise: 0 });
    expect(headings()).toEqual(["Join this class", "Batches and dates"]);
    expect(screen.getByText("Not enough ratings yet")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/experienced professional/i);
  });
});

describe("the webinar page", () => {
  it("shows every section of a full plan", () => {
    webinarPage(full);
    expect(headings()).toEqual([
      "Webinar registration",
      "About this webinar",
      "What the live room is like",
      "What you’ll learn",
      "Who it’s for",
      "What’s included",
      "Before you come",
      "Your host",
      "Questions",
    ]);
    expect(screen.getAllByText(/illustration/i)).toHaveLength(1);
  });

  it("says a webinar with no date is opening soon", () => {
    webinarPage(bare);
    expect(headings()).toEqual([
      "Webinar registration",
      "What the live room is like",
    ]);
    expect(screen.getByText("Opening soon")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Registration Opening Soon" }),
    ).toBeDisabled();
  });
});
