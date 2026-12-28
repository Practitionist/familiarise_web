/**
 * The Sell pages' List and Grid views: list by default, the view held in the
 * URL, and a row offering exactly what its card offers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncExternalStore, type ReactNode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const urlListeners = vi.hoisted(() => new Set<() => void>());
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/expert/exp-1/sell/programs",
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => {
    const search = useSyncExternalStore(
      (listener) => {
        urlListeners.add(listener);
        return () => urlListeners.delete(listener);
      },
      () => window.location.search,
    );
    return new URLSearchParams(search);
  },
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/hooks/useExpertShareHref", () => ({
  appendExpertShareAttribution: (href: string) => href,
  useExpertShareHref: () => null,
}));
vi.mock("@/hooks/useVerificationStatus", () => ({
  useOfferingsListed: () => true,
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import { OfferingCard } from "@/components/offerings/list/OfferingCard";
import type { OfferingItemProps } from "@/components/offerings/list/offering-item";
import { OfferingRowItem } from "@/components/offerings/list/OfferingRowItem";
import {
  batchPhase,
  buildOfferingRows,
  type OfferingRow,
} from "@/components/offerings/list/offering-rows";
import { SellTabLinks } from "@/components/offerings/list/SellTabLinks";
import { EventManagementDashboard } from "@/components/planner/components/EventManagementDashboard";

// The confirm dialogs choose sheet or dialog by viewport; jsdom has none.
beforeEach(() => {
  window.matchMedia = vi.fn().mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

const NOW = new Date("2027-01-15T10:00:00Z");

const classEvent = (id: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    type: "class",
    status: "SCHEDULED",
    isCollaborated: false,
    collaboratorRole: "HOST",
    firstSessionAt: "2027-02-01T10:00:00Z",
    schedulingPeriodEndsAt: "2027-04-01T10:00:00Z",
    appointment: null,
    waitingCount: 0,
    classPlan: {
      id: "plan-pm",
      title: "Product practice",
      description: "",
      pricePaise: 500_000,
      durationInMonths: 2,
      sessionsPerWeek: 2,
      sessionDurationInHours: 1,
      maxParticipants: 10,
      topics: ["a"],
      classContents: [{}, {}],
    },
    ...over,
  }) as never;

const rowsOf = (classes: never[]) =>
  buildOfferingRows({
    consultationPlans: [],
    mentorshipPlans: [],
    webinars: [],
    classes,
    participantCounts: {},
  });

const mentorship = buildOfferingRows({
  consultationPlans: [],
  mentorshipPlans: [
    {
      type: "mentorship",
      id: "m1",
      mentorshipPlan: {
        id: "m1",
        title: "Weekly mentorship",
        status: "PUBLISHED",
        pricePaise: 800_000,
        durationInMonths: 1,
        sessionsPerWeek: 1,
        trialEnabled: true,
        trialPricePaise: 0,
      },
    } as never,
  ],
  webinars: [],
  classes: [],
  participantCounts: {},
})[0];

const base = (row: OfferingRow): OfferingItemProps => ({
  row,
  editHref: "/edit",
  duplicateHref: "/duplicate",
  onArchiveToggle: vi.fn(),
  onDelete: vi.fn(),
  listed: true,
  now: NOW,
});

/** Every link, button and menu item one rendered offering has. */
async function actionsOf(node: ReactNode) {
  const view = render(<>{node}</>);
  const named = (el: Element) =>
    [
      el.getAttribute("aria-label") ?? el.textContent?.trim(),
      el.getAttribute("href") ?? "",
      el.getAttribute("aria-disabled") ?? "",
    ].join("|");
  const found = [...view.container.querySelectorAll("a, button")].map(named);
  const more = view.queryByRole("button", { name: /^More actions/ });
  if (more) {
    fireEvent.keyDown(more, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    found.push(...within(menu).getAllByRole("menuitem").map(named));
  }
  cleanup();
  return found.sort();
}

const [upcoming] = rowsOf([classEvent("c1")]);

const STATES: [string, OfferingItemProps, string[]][] = [
  ["published", base(upcoming), ["Edit", "Share link", "Archive"]],
  [
    "draft",
    base(rowsOf([classEvent("c1", { status: "DRAFT" })])[0]),
    ["Edit", "Archive"],
  ],
  [
    "archived",
    base(
      rowsOf([
        classEvent("c1", {
          classPlan: {
            id: "p",
            title: "Old class",
            pricePaise: 1,
            durationInMonths: 1,
            archivedAt: "2026-01-01",
          },
        }),
      ])[0],
    ),
    ["Restore"],
  ],
  [
    "organisation governed",
    {
      ...base(upcoming),
      stat: {
        bookings: 2,
        earningsPaise: 100,
        orgGoverned: true,
        canDelete: true,
      } as never,
    },
    ["Archive", "Delete"],
  ],
  [
    "collaborated",
    base(
      rowsOf([
        classEvent("c1", {
          isCollaborated: true,
          collaboratorRole: "CO_HOST",
        }),
      ])[0],
    ),
    ["Share link"],
  ],
  ["unverified", { ...base(upcoming), listed: false }, ["Edit"]],
  [
    "join window",
    {
      ...base(upcoming),
      join: { canJoin: true, isJoining: false, onJoin: vi.fn() },
    },
    ["Join"],
  ],
  [
    "trials",
    { ...base(mentorship), trials: { href: "/requests?type=trial" } },
    ["Trials"],
  ],
  [
    "needs times",
    {
      ...base(rowsOf([classEvent("c1", { firstSessionAt: null })])[0]),
      scheduleHref: "/timings",
    },
    ["Set times"],
  ],
];

describe("a list row against its grid card", () => {
  it.each(STATES)("offers the same actions: %s", async (_, props, present) => {
    const row = await actionsOf(<OfferingRowItem {...props} />);
    const card = await actionsOf(<OfferingCard {...props} />);
    expect(row).toEqual(card);
    for (const name of present) {
      expect(row.some((action) => action.startsWith(`${name}|`))).toBe(true);
    }
  });

  it("keeps the card's facts, all but the type its tab names", () => {
    render(
      <ul>
        <OfferingRowItem
          {...base(
            rowsOf([
              classEvent("c1", {
                waitingCount: 3,
                isCollaborated: true,
                collaboratorRole: "CO_HOST",
              }),
            ])[0],
          )}
        />
      </ul>,
    );
    const text = document.body.textContent ?? "";
    for (const fact of [
      "2 months",
      "2x/wk",
      "1 topic",
      "2 modules",
      "0/10 seats",
      "3 waiting",
      "Co-host",
      "Published",
    ]) {
      expect(text).toContain(fact);
    }
  });
});

describe("several batches of one class", () => {
  const batches = rowsOf([
    classEvent("late"),
    classEvent("done", {
      status: "COMPLETED",
      firstSessionAt: "2026-09-01T10:00:00Z",
    }),
    classEvent("now", { firstSessionAt: "2027-01-01T10:00:00Z" }),
  ]);

  it("lists them in batch order and says where each stands", () => {
    expect(batches.map((row) => row.instanceId)).toEqual([
      "done",
      "now",
      "late",
    ]);
    expect(batches.map((row) => batchPhase(row, NOW))).toEqual([
      "finished",
      "running",
      "not_started",
    ]);
  });

  it("does not pass the class's totals off as one batch's", () => {
    const stat = {
      planType: "class" as const,
      planId: "p",
      title: "Product practice",
      bookings: 35,
      earningsPaise: 100,
      archived: false,
      waitingCount: 0,
      orgGoverned: false,
      canDelete: false,
    };
    render(<OfferingCard {...base(batches[1])} stat={stat} />);
    expect(document.body.textContent).toContain("earned across all batches");
  });

  it("says a completed batch is over once, not twice", () => {
    render(<OfferingCard {...base(batches[0])} />);
    expect(screen.getByText("Finished")).toBeTruthy();
    expect(screen.queryByText("Completed")).toBeNull();
    cleanup();
  });

  it("claims no phase for a draft or a batch with no placed session", () => {
    const rows = rowsOf([
      classEvent("a", { status: "DRAFT" }),
      classEvent("b", {
        firstSessionAt: null,
        schedulingPeriodStartsAt: "2026-12-01T10:00:00Z",
      }),
    ]);
    expect(rows.map((row) => batchPhase(row, NOW))).toEqual([null, null]);
  });
});

describe("the view in the URL", () => {
  const data = {
    webinars: [],
    classes: [classEvent("c1")],
    participantCounts: {},
  };
  const page = (search: string) => {
    window.history.replaceState(null, "", `/sell${search}`);
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <EventManagementDashboard expertId="exp-1" data={data} type="class" />
      </QueryClientProvider>,
    );
  };
  const pressed = (name: string) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed");

  beforeEach(() => {
    const replace = window.history.replaceState.bind(window.history);
    vi.spyOn(window.history, "replaceState").mockImplementation((...args) => {
      replace(...args);
      urlListeners.forEach((listener) => listener());
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each(["", "?view=nonsense"])("opens as a list for %j", (search) => {
    page(search);
    expect(pressed("List")).toBe("true");
    expect(screen.getByRole("list")).toBeTruthy();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("shows the grid for ?view=grid and drops the key for the list", () => {
    page("?tab=classes&view=grid");
    expect(screen.getByRole("article")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "List" }));
    expect(window.location.search).toBe("?tab=classes");
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("survives a search and Clear, which the view alone never offers", async () => {
    page("?view=grid");
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "zzz" },
    });
    await waitFor(() => expect(window.location.search).toContain("q=zzz"));
    expect(window.location.search).toContain("view=grid");
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(window.location.search).toBe("?view=grid");
    expect(screen.getByRole("article")).toBeTruthy();
  });

  it.each([
    ["?tab=webinars&view=grid", "&view=grid"],
    ["?tab=webinars", ""],
  ])("carries %s to the other tab", (search, suffix) => {
    window.history.replaceState(null, "", `/sell${search}`);
    render(
      <SellTabLinks
        expertId="exp-1"
        title="Group programs"
        page="programs"
        options={[{ value: "classes", label: "Classes" }]}
        active="webinars"
      >
        panel
      </SellTabLinks>,
    );
    expect(
      screen.getByRole("link", { name: "Classes" }).getAttribute("href"),
    ).toBe(`/dashboard/expert/exp-1/sell/programs?tab=classes${suffix}`);
  });
});
