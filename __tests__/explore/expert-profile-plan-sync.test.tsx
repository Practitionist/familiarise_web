/**
 * The expert profile keeps one plan selection: the booking panel chooses it,
 * the Plans section and the phone bar follow it, and
 * `?tab=consultation|mentorship&plan=<id>` seeds it, with an unknown tab or a
 * plan this expert doesn't sell falling back to the defaults.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

// The address bar as Next exposes it: `replaceUrl` writes it and every
// `useSearchParams` reader re-renders, as Next's patched replaceState does.
const mockUrl = vi.hoisted(() => ({
  search: new URLSearchParams(),
  listeners: new Set<() => void>(),
  set(search: URLSearchParams) {
    this.search = search;
    for (const listener of this.listeners) listener();
  },
}));
const mockPush = vi.hoisted(() => vi.fn());
const mockSession = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react");
  const subscribe = (listener: () => void) => {
    mockUrl.listeners.add(listener);
    return () => mockUrl.listeners.delete(listener);
  };
  return {
    useRouter: () => ({ push: mockPush }),
    usePathname: () => "/explore/experts/cp-1",
    useSearchParams: () =>
      useSyncExternalStore(subscribe, () => mockUrl.search),
  };
});
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    const url = new URL(target, "https://x.test");
    window.history.replaceState(null, "", url.pathname + url.search);
    mockUrl.set(url.searchParams);
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: mockSession.data, isPending: false }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({ formatBuyerPrice: (paise: number) => `₹${paise}` }),
}));
vi.mock("@/lib/time/use-display-zone", () => ({
  useDisplayZone: () => ({
    zone: "UTC",
    usingDeviceZone: false,
    canSwitch: false,
    toggle: () => undefined,
  }),
}));
vi.mock("@/lib/scheduling/use-availability-window", () => ({
  invalidateAvailability: vi.fn(),
}));
vi.mock("@/app/explore/experts/[expertId]/use-next-available", () => ({
  useNextAvailableLabel: () => null,
}));
// The sections around the plans are not under test.
vi.mock("@/app/explore/experts/[expertId]/components/ProfileHeader", () => ({
  ProfileHeader: () => null,
}));
vi.mock("@/app/explore/experts/[expertId]/components/AboutSection", () => ({
  aboutContent: () => ({ present: true }),
  AboutSection: () => null,
}));
vi.mock(
  "@/app/explore/experts/[expertId]/components/ExperienceSection",
  () => ({ ExperienceSection: () => null }),
);
vi.mock(
  "@/app/explore/experts/[expertId]/components/ClassesAndWebinars",
  () => ({ ClassesAndWebinars: () => null }),
);
vi.mock("@/app/explore/experts/[expertId]/components/ProfileProducts", () => ({
  ProfileProducts: () => null,
}));
vi.mock("@/app/explore/experts/[expertId]/components/ReviewsSection", () => ({
  ReviewsSection: () => null,
}));
vi.mock("@/components/reviews/ProfileReviewComposer", () => ({
  ProfileReviewComposer: () => null,
}));
interface SidebarOption {
  id: string;
}
interface SidebarProps {
  handleConsultationBooking?: (
    planId: string,
    pick: { startsAt: string; endsAt: string },
  ) => void;
  selectedPlanId: string;
  onSelectPlanId: (id: string) => void;
}
// Each sidebar toggle reads as the plan it has selected, with a button per plan.
function mockSidebar(kind: string) {
  return function Sidebar({
    selectedPlanId,
    onSelectPlanId,
    handleConsultationBooking,
    options,
  }: SidebarProps & { options: SidebarOption[] }) {
    return (
      <div data-testid={`${kind}-sidebar`}>
        <p>
          {kind} sidebar: {selectedPlanId}
        </p>
        {handleConsultationBooking && (
          <button
            type="button"
            onClick={() =>
              handleConsultationBooking(selectedPlanId, {
                startsAt: "2026-11-04T10:00:00.000Z",
                endsAt: "2026-11-04T11:00:00.000Z",
              })
            }
          >
            go to checkout
          </button>
        )}
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            onClick={() => onSelectPlanId(option.id)}
          >
            sidebar {option.id}
          </button>
        ))}
      </div>
    );
  };
}
vi.mock(
  "@/app/explore/experts/[expertId]/components/ConsultationPricingToggle",
  () => {
    const Sidebar = mockSidebar("consultation");
    return {
      __esModule: true,
      default: (
        props: SidebarProps & { consultationOptions: SidebarOption[] },
      ) => <Sidebar {...props} options={props.consultationOptions} />,
    };
  },
);
vi.mock(
  "@/app/explore/experts/[expertId]/components/MentorshipPricingToggle",
  () => {
    const Sidebar = mockSidebar("mentorship");
    return {
      __esModule: true,
      default: (
        props: SidebarProps & { mentorshipOptions: SidebarOption[] },
      ) => <Sidebar {...props} options={props.mentorshipOptions} />,
    };
  },
);

import { ExpertProfileClient } from "@/app/explore/experts/[expertId]/ExpertProfileClient";
import { planSelection } from "@/lib/explore/plan-selection";
import type { ExpertDetailData } from "@/app/explore/experts/[expertId]/types";

const consultationPlan = (
  id: string,
  title: string,
  durationInHours: number,
) => ({
  id,
  title,
  subtitle: null,
  description: null,
  durationInHours,
  pricePaise: 1000 * durationInHours,
  whatsIncluded: [],
  learningOutcomes: [],
  targetAudience: [],
  language: "English",
  level: "BEGINNER",
});

const mentorshipPlan = (
  id: string,
  title: string,
  durationInMonths: number,
) => ({
  id,
  title,
  subtitle: null,
  description: null,
  durationInMonths,
  durationInWeeks: null,
  pricePaise: 9000,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 4 * durationInMonths,
  emailSupport: "GENERAL",
  trialEnabled: false,
  whatsIncluded: [],
  learningOutcomes: [],
  targetAudience: [],
  mentorshipContents: [],
  language: "English",
  level: "BEGINNER",
});

const expert = () =>
  ({
    id: "cp-1",
    userId: "u-expert",
    bookingMode: "INSTANT",
    isAcceptingRequests: true,
    consultationPlans: [
      consultationPlan("c1", "Quick call", 1),
      consultationPlan("c2", "Deep dive", 2),
    ],
    mentorshipPlans: [
      mentorshipPlan("m1", "Starter", 1),
      mentorshipPlan("m2", "Growth", 3),
    ],
    classPlans: [],
    achievements: [],
    scheduleType: "WEEKLY",
    availabilityWindowsWeekly: [],
    webinarPlans: [],
    _count: { reviews: 0 },
    publishedRating: null,
    ratedReviewerCount: 0,
    user: {
      name: "Asha Rao",
      image: null,
      workExperiences: [],
      educations: [],
      certifications: [],
    },
  }) as unknown as ExpertDetailData;

function renderProfile() {
  const details = expert();
  render(
    <ExpertProfileClient
      expertDetails={details}
      userDetails={details.user}
      reviews={{ reviews: [], nextCursor: null }}
      reviewSummary={{
        breakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
      }}
      digitalProducts={[]}
    />,
  );
}

const snapshot = () => within(screen.getByRole("region", { name: "Plans" }));
const snapshotPlanHeading = () =>
  snapshot().getByRole("heading", { level: 3 }).textContent;

/** Opens the profile on this query, as a fresh visit would. */
function visit(query: Record<string, string> = {}) {
  const search = new URLSearchParams(query);
  window.history.replaceState(null, "", `/explore/experts/cp-1?${search}`);
  mockUrl.search = search;
}

// The phone bar watches the panel; here nothing is ever reported in view.
class QuietObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => {
  globalThis.IntersectionObserver =
    QuietObserver as unknown as typeof IntersectionObserver;
  // The price provider's media queries.
  window.matchMedia = () =>
    ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }) as unknown as MediaQueryList;
});
beforeEach(() => {
  visit();
  mockSession.data = null;
});

describe("the booking panel drives the Plans section", () => {
  it("adds a Plans tab for an expert with 1:1 plans", () => {
    renderProfile();
    expect(
      screen.getByRole("navigation", { name: "Profile sections" }),
    ).toHaveTextContent(/^AboutPlans$/);
  });

  it("the Plans section has no picker of its own", () => {
    renderProfile();
    expect(snapshot().queryAllByRole("button")).toHaveLength(0);
    expect(snapshot().queryAllByRole("tab")).toHaveLength(0);
  });

  it("a plan chosen in the panel is shown in the Plans section", () => {
    renderProfile();
    expect(snapshotPlanHeading()).toBe("Quick call");
    fireEvent.click(screen.getByRole("button", { name: "sidebar c2" }));
    expect(screen.getByText("consultation sidebar: c2")).toBeInTheDocument();
    expect(snapshotPlanHeading()).toBe("Deep dive");
  });

  it("choosing a plan never scrolls the page", () => {
    const into = vi.fn();
    const to = vi.fn();
    Element.prototype.scrollIntoView = into;
    window.scrollTo = to;
    renderProfile();
    fireEvent.click(screen.getByRole("button", { name: "sidebar c2" }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Mentorship/ }));
    expect(into).not.toHaveBeenCalled();
    expect(to).not.toHaveBeenCalled();
  });

  it("switching the panel to Mentorship switches the Plans section", () => {
    renderProfile();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Mentorship/ }));
    expect(screen.getByText("mentorship sidebar: m1")).toBeInTheDocument();
    expect(snapshotPlanHeading()).toBe("Starter");
    fireEvent.click(screen.getByRole("button", { name: "sidebar m2" }));
    expect(snapshotPlanHeading()).toBe("Growth");
  });

  it("the phone bar names the panel's choice", () => {
    renderProfile();
    fireEvent.click(screen.getByRole("button", { name: "sidebar c2" }));
    expect(
      screen.getByRole("button", { name: "See times" }).parentElement,
    ).toHaveTextContent("Deep dive");
  });

  it.each([
    ["the expert's own profile", { role: "MEMBER", expertProfileId: "cp-1" }],
    ["a back-office account", { role: "ADMIN" }],
  ])("the phone bar offers no booking to %s", (_who, user) => {
    mockSession.data = { user: { id: "u-viewer", ...user } };
    renderProfile();
    expect(screen.queryByRole("button", { name: "See times" })).toBeNull();
  });
});

describe("the URL seeds the selection", () => {
  it("?tab=mentorship&plan= preselects that plan in both places", () => {
    visit({ tab: "mentorship", plan: "m2" });
    renderProfile();
    expect(snapshotPlanHeading()).toBe("Growth");
    expect(screen.getByText("mentorship sidebar: m2")).toBeInTheDocument();
  });

  it("?tab=consultation&plan= preselects a consultation", () => {
    visit({ tab: "consultation", plan: "c2" });
    renderProfile();
    expect(snapshotPlanHeading()).toBe("Deep dive");
    expect(screen.getByText("consultation sidebar: c2")).toBeInTheDocument();
  });

  it("a choice is written to the URL, keeping its other parameters", () => {
    visit({ action: "book" });
    renderProfile();
    fireEvent.click(screen.getByRole("button", { name: "sidebar c2" }));
    expect(Object.fromEntries(mockUrl.search)).toEqual({
      action: "book",
      tab: "consultation",
      plan: "c2",
    });
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Mentorship/ }));
    expect(mockUrl.search.get("tab")).toBe("mentorship");
    expect(mockUrl.search.get("plan")).toBe("m1");
  });

  it("switching back to a tab keeps the plan last chosen there", () => {
    renderProfile();
    fireEvent.click(screen.getByRole("button", { name: "sidebar c2" }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Mentorship/ }));
    fireEvent.mouseDown(screen.getByRole("tab", { name: /One-time/ }));
    expect(snapshotPlanHeading()).toBe("Deep dive");
    expect(screen.getByText("consultation sidebar: c2")).toBeInTheDocument();
  });

  it("a URL change on the open profile moves both selections", () => {
    renderProfile();
    act(() => mockUrl.set(new URLSearchParams({ plan: "m2" })));
    expect(snapshotPlanHeading()).toBe("Growth");
    expect(screen.getByText("mentorship sidebar: m2")).toBeInTheDocument();
  });

  it("an unknown tab and a plan this expert doesn't sell fall back to the defaults", () => {
    visit({ tab: "webinar", plan: "someone-else" });
    renderProfile();
    expect(snapshotPlanHeading()).toBe("Quick call");
    expect(screen.getByText("consultation sidebar: c1")).toBeInTheDocument();
  });
});

describe("planSelection", () => {
  const ids = { consultation: ["c1", "c2"], mentorship: ["m1", "m2"] };
  const select = (query: Record<string, string>) =>
    planSelection(new URLSearchParams(query), ids.consultation, ids.mentorship);

  it("reads the tab from a known plan id when the tab is missing", () => {
    expect(select({ plan: "m2" })).toEqual({
      tab: "mentorship",
      consultationPlanId: "c1",
      mentorshipPlanId: "m2",
    });
  });

  it("falls back to the remembered plan of the kind the URL doesn't name", () => {
    expect(
      planSelection(
        new URLSearchParams({ plan: "c2" }),
        ids.consultation,
        ids.mentorship,
        { mentorship: "m2", consultation: "gone" },
      ),
    ).toEqual({
      tab: "consultation",
      consultationPlanId: "c2",
      mentorshipPlanId: "m2",
    });
  });

  it("keeps a trial link on the mentorship tab", () => {
    expect(select({ action: "trial" }).tab).toBe("mentorship");
  });

  it("ignores a tab the expert has no plan of", () => {
    expect(
      planSelection(
        new URLSearchParams({ tab: "consultation" }),
        [],
        ids.mentorship,
      ),
    ).toEqual({
      tab: "mentorship",
      consultationPlanId: "",
      mentorshipPlanId: "m1",
    });
  });
});

it("a guest going to checkout carries the checkout and the way back to their time", () => {
  renderProfile();
  fireEvent.click(screen.getByRole("button", { name: "go to checkout" }));
  const signIn = new URL(String(mockPush.mock.calls[0][0]), "https://x.test");
  expect(signIn.pathname).toBe("/auth/signin");
  expect(signIn.searchParams.get("callbackUrl")).toMatch(
    /^\/checkout\/plans\/consultation\/c1\?/,
  );
  const back = new URL(
    signIn.searchParams.get("returnTo") ?? "",
    "https://x.test",
  );
  expect(back.pathname).toBe("/explore/experts/cp-1");
  expect(Object.fromEntries(back.searchParams)).toEqual({
    action: "book",
    plan: "c1",
    startsAt: "2026-11-04T10:00:00.000Z",
    endsAt: "2026-11-04T11:00:00.000Z",
  });
});
