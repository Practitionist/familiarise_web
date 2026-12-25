/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const list = vi.hoisted(() => ({ programs: [] as unknown[] }));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/app/explore/programs/hooks", () => ({
  useProgramsFilters: () => ({
    programType: "all",
    filters: {},
    selectedLevel: "all",
    viewMode: "list",
    localSearchValue: "",
  }),
  usePrograms: () => ({
    programs: list.programs,
    error: null,
    isLoading: false,
    isRefreshing: false,
    hasMore: false,
  }),
  useCuratedPrograms: () => ({ programs: [], isLoading: false }),
  useTopicsWithCount: () => ({
    topics: [{ id: "t1", name: "Design", programCount: 1 }],
    isLoading: false,
  }),
  useProgramFilterChips: () => ({ chips: [] }),
  useInfiniteScroll: () => ({ current: null }),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import ProgramsInteractiveContent from "@/app/explore/programs/ProgramsInteractiveContent";
import type { UpcomingProgram } from "@/lib/data/upcoming-programs";

const run: UpcomingProgram = {
  id: "w1",
  type: "webinar",
  href: "/explore/programs/plans/webinars/p1",
  title: "Negotiation basics",
  subtitle: null,
  imageUrl: "/placeholder.svg",
  startsAt: "2099-01-05T13:30:00.000Z",
  pricePaise: 0,
  level: "BEGINNER",
  language: "English",
  sessions: null,
  hours: 1,
  seats: 10,
  seatsLeft: 10,
  teacher: null,
};

const renderPage = (webinars: number, upcoming: UpcomingProgram[]) =>
  render(
    <ProgramsInteractiveContent
      initialTrending={[]}
      initialNewest={[]}
      initialTopics={[]}
      initialStats={{
        publishedClassCount: 0,
        publishedWebinarCount: webinars,
        enrolledLearnerCount: 0,
      }}
      upcoming={upcoming}
    />,
  );

const heading = (name: string | RegExp) =>
  screen.queryByRole("heading", { name });

describe("programs page with a small catalogue", () => {
  beforeEach(() => {
    list.programs = [];
  });

  it("offers a way on instead of a list and filters when there is nothing", () => {
    renderPage(0, []);
    expect(heading("No classes or webinars to book right now")).toBeTruthy();
    expect(screen.queryByLabelText("Search programs")).toBeNull();
    expect(heading("Coming up")).toBeNull();
    expect(heading("Browse by topic")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Teach a class or webinar" }),
    ).toHaveAttribute("href", "/become-an-expert");
  });

  it("lists one coming run without week headings, shelves, counts or pictures", () => {
    list.programs = [
      {
        id: "p1",
        type: "webinar",
        title: "Negotiation basics",
        imageUrl: "/placeholder.svg",
        pricePaise: 0,
        durationInHours: 1,
        level: "BEGINNER",
        language: "English",
      },
    ];
    const { container } = renderPage(1, [run]);
    expect(heading("Coming up")).toBeTruthy();
    expect(heading(/^Week of/)).toBeNull();
    expect(heading("Most active this month")).toBeNull();
    expect(heading("Newly added")).toBeNull();
    expect(heading("Browse by topic")).toBeNull();
    expect(screen.queryByText("webinars")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByLabelText("Search programs")).toBeTruthy();
  });

  it("leaves out a run that started while the page was cached", () => {
    renderPage(1, [{ ...run, startsAt: "2020-01-05T13:30:00.000Z" }]);
    expect(heading("Coming up")).toBeNull();
  });
});
