import { beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  PlanBefore,
  PlanOutcomes,
  PlanQuestions,
  PlanRoadmap,
  menuOf,
  planSectionsPresent,
} from "@/app/explore/programs/plans/components/PlanSections";
import { DetailsFrame } from "@/components/explore/details/DetailsFrame";

beforeAll(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

const ENTRIES = [
  { id: "about", label: "About", present: true },
  { id: "learn", label: "What you learn", present: false },
  { id: "dates", label: "Dates", present: true },
];

describe("the details page frame", () => {
  it("lists only the sections the page shows", () => {
    render(
      <DetailsFrame
        menu={menuOf(ENTRIES)}
        menuLabel="Class sections"
        panel={<p>Panel</p>}
      />,
    );
    expect(
      screen.getAllByRole("link").map((link) => link.getAttribute("href")),
    ).toEqual(["#about", "#dates"]);
  });

  it("draws no menu for a page with one section", () => {
    render(
      <DetailsFrame
        menu={menuOf(ENTRIES.slice(0, 2))}
        menuLabel="Class sections"
        panel={<p>Panel</p>}
      />,
    );
    expect(screen.queryByRole("navigation")).toBeNull();
  });
});

describe("plan sections", () => {
  it("leave nothing behind when the plan has nothing to say", () => {
    const { container } = render(
      <>
        <PlanOutcomes items={[]} />
        <PlanBefore title="Before you join" plan={{}} />
        <PlanQuestions faqs={[]} />
      </>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(Object.values(planSectionsPresent({}))).not.toContain(true);
  });

  it("show topics even when there is nothing else to prepare", () => {
    const plan = { topics: [{ id: "t", name: "Caching" }] };
    render(<PlanBefore title="Before you join" plan={plan} />);
    expect(planSectionsPresent(plan).before).toBe(true);
    expect(screen.getByText("Caching")).toBeInTheDocument();
    expect(screen.queryByText("Prerequisites")).toBeNull();
  });

  it("number a roadmap straight through its weeks", () => {
    const step = (order: number, sectionLabel: string) => ({
      id: `s${order}`,
      title: `Step ${order}`,
      description: "",
      order,
      sectionLabel,
    });
    render(
      <PlanRoadmap
        title="Your roadmap"
        items={[step(1, "Week 1"), step(2, "Week 1"), step(3, "Week 2")]}
      />,
    );
    expect(
      screen.getAllByRole("list").map((list) => list.getAttribute("start")),
    ).toEqual(["1", "3"]);
  });
});
