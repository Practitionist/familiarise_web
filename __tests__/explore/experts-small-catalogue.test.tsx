/**
 * The expert directory with nobody, a few and enough experts: no shelves until
 * they would say something the list does not, and no filters with nothing to filter.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import ExpertsInteractiveContent from "@/app/explore/experts/ExpertsInteractiveContent";
import { DEFAULT_EXPERT_FILTERS } from "@/app/explore/experts/utils";
import type { IExpertCardData } from "@/types/expert";

const state = vi.hoisted(() => ({ experts: [] as unknown[] }));

vi.mock("@/app/explore/experts/hooks", async () => {
  const chips = await vi.importActual<
    typeof import("@/app/explore/experts/hooks/useExpertFilterChips")
  >("@/app/explore/experts/hooks/useExpertFilterChips");
  return {
    useExpertFilterChips: chips.useExpertFilterChips,
    useExpertsFilters: () => ({
      filters: DEFAULT_EXPERT_FILTERS,
      updateFilters: vi.fn(),
      clearFilters: vi.fn(),
    }),
    useExperts: () => ({
      experts: state.experts,
      isLoading: false,
      isLoadingMore: false,
      isRefetching: false,
      hasMore: false,
      loadMore: vi.fn(),
    }),
    useInfiniteScroll: () => ({ current: null }),
  };
});

vi.mock("@/components/marketing/font", () => ({
  hanken: { variable: "" },
}));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const people = (n: number): IExpertCardData[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `e${i}`,
    rating: 4.8,
    reviewCount: 6,
    headline: null,
    experience: null,
    description: null,
    createdAt: new Date("2026-01-01"),
    isVerified: true,
    user: { id: `u${i}`, name: `Person ${i}`, image: null },
    domain: { id: "d1", name: "Business" },
    subDomains: [],
    tags: [],
  }));

function renderDirectory(total: number) {
  const all = people(total);
  state.experts = all.slice(0, 10);
  render(
    <ExpertsInteractiveContent
      stats={[]}
      metadata={{
        domains: [{ id: "d1", name: "Business" }],
        subdomains: [],
        tags: [],
        expertMetadata: {
          totalExperts: total,
          expertsByDomain: [{ id: "d1", name: "Business", expertCount: total }],
          averageRating: 0,
          publishedReviewCount: 0,
          completedSessions: 0,
        },
        availableLanguages: [],
        availableCompanies: [],
      }}
      featuredExperts={all.slice(0, 5)}
      trendingExperts={all.slice(0, 8)}
      newestExperts={all.slice(0, 8)}
    />,
  );
}

const shelfNames = [
  "Highest rated",
  "Recently reviewed",
  "Newly joined",
  "Browse by field",
];
const heading = (name: string) => screen.queryByRole("heading", { name });

describe("expert directory by catalogue size", () => {
  it("with nobody, offers the two ways on instead of a list and filters", () => {
    renderDirectory(0);
    expect(heading("Who are you looking for?")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Become an expert" }),
    ).toHaveAttribute("href", "/become-an-expert");
    expect(
      screen.getByRole("link", { name: "Tell us what you need" }),
    ).toHaveAttribute("href", "/contactus");
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    for (const name of shelfNames) expect(heading(name)).toBeNull();
  });

  it("with 5, goes straight to search and the list", () => {
    renderDirectory(5);
    expect(
      screen.getByRole("searchbox", { name: "Search experts" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(5);
    for (const name of shelfNames) expect(heading(name)).toBeNull();
  });

  it("with 12, adds the shelves and field tiles", () => {
    renderDirectory(12);
    for (const name of shelfNames) expect(heading(name)).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Person 0" })).toHaveTextContent(
      "View Profile",
    );
  });
});
