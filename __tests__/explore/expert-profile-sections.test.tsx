/**
 * The expert profile with a full, a partial and an almost empty profile: a
 * section and its menu entry show only when there is something in them, the
 * three history sections stay separate, choosing a plan row selects it, and
 * the section menu marks the section being read.
 */

import { beforeAll, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

const mockReplace = vi.hoisted(() => vi.fn());
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/explore/experts/cp-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/navigation/history", () => ({ replaceUrl: mockReplace }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({
    formatBuyerPrice: (paise: number) => `₹${paise}`,
    formatBuyerPriceLabel: (paise: number) => `₹${paise}`,
    noteFor: () => null,
    gstRegistered: false,
  }),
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
vi.mock("@/components/reviews/ProfileReviewComposer", () => ({
  ProfileReviewComposer: () => null,
}));
vi.mock("@/app/explore/programs/components/ProgramCard", () => ({
  __esModule: true,
  default: ({ program }: { program: { title: string } }) => (
    <p>{program.title}</p>
  ),
}));
vi.mock(
  "@/app/explore/experts/[expertId]/components/ConsultationPricingToggle",
  () => ({ __esModule: true, default: () => null }),
);

import { SectionMenu } from "@/components/explore/details/SectionMenu";
import { ExpertProfileClient } from "@/app/explore/experts/[expertId]/ExpertProfileClient";
import type { ExpertDetailData } from "@/app/explore/experts/[expertId]/types";
import type { PublicProductCard } from "@/lib/data/digital-products-public";

beforeAll(() => {
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
});

const bare = {
  id: "cp-1",
  userId: "u-expert",
  bookingMode: "INSTANT",
  isAcceptingRequests: true,
  isVerified: true,
  consultationPlans: [],
  mentorshipPlans: [],
  classPlans: [],
  webinarPlans: [],
  tags: [],
  subDomains: [],
  languages: [],
  offeringFormats: [],
  toolsAndTechnologies: [],
  achievements: [],
  scheduleType: "WEEKLY",
  availabilityWindowsWeekly: [],
  domain: { name: "Technology" },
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
};

const consultation = {
  id: "c1",
  title: "Mock interview",
  durationInHours: 1,
  pricePaise: 1200,
  language: "English",
  level: "BEGINNER",
};

const full = {
  ...bare,
  description: "I build payment systems.",
  headline: "Let’s get yours out of the way.",
  experience: 7,
  languages: ["English", "Hindi"],
  consultationPlans: [consultation],
  classPlans: [{ id: "cl1", title: "DSA circle", classes: [] }],
  achievements: [
    {
      id: "a1",
      title: "Speaker at PayConf",
      description: null,
      url: "https://payconf.example/talks/1",
      achievementType: "TALK",
    },
  ],
  availabilityWindowsWeekly: [
    {
      timezone: "Asia/Kolkata",
      localStartDay: "MONDAY",
      localStartMinutes: 600,
      localEndDay: "MONDAY",
      localEndMinutes: 720,
    },
  ],
  _count: { reviews: 0 },
  user: {
    ...bare.user,
    workExperiences: [
      {
        id: "w1",
        title: "Senior engineer",
        company: "Payrail",
        startDate: "2022-03-01",
        endDate: null,
        isCurrent: true,
      },
    ],
    educations: [
      {
        id: "e1",
        degree: "B.E.",
        institution: "Deccan College",
        startYear: 2015,
        endYear: 2019,
      },
    ],
    certifications: [
      {
        id: "z1",
        name: "Solutions architect",
        issuingOrganization: "Nimbus",
        issueDate: "2024-03-01",
        expiryDate: null,
        credentialId: "NC-1",
        credentialUrl: "https://nimbus.example/c/1",
        documentOnFile: false,
      },
    ],
  },
};

const product = {
  id: "d1",
  slug: "resume",
  title: "Resume guide",
  subtitle: null,
  category: "TEMPLATE",
  pricePaise: 299,
  struckPricePaise: null,
  struckUntil: null,
  coverImagePath: null,
  fileCount: 4,
  rating: null,
} as unknown as PublicProductCard;

function renderProfile(data: unknown, products: PublicProductCard[] = []) {
  const details = data as ExpertDetailData;
  return render(
    <ExpertProfileClient
      expertDetails={details}
      userDetails={details.user}
      reviews={{ reviews: [], nextCursor: null }}
      reviewSummary={{ breakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 } }}
      digitalProducts={products}
    />,
  );
}

const headings = () =>
  screen
    .getAllByRole("heading", { level: 2 })
    .map((heading) => heading.textContent);

it("shows a full profile in order, with three separate history sections", () => {
  renderProfile(full, [product]);
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  // The name alone: the verified tick stands beside the heading, not in it.
  expect(screen.getByRole("heading", { level: 1 })).toHaveAccessibleName(
    "Asha Rao",
  );
  expect(screen.getByText("Senior engineer at Payrail")).toBeInTheDocument();
  expect(headings()).toEqual([
    "About",
    "Experience1",
    "Education1",
    "Certifications1",
    "Achievements1",
    "Plans",
    "Book a session",
    "Usually available",
    "How booking works",
    "Programs by this expert",
    "Digital products",
    "Reviews",
  ]);
  expect(screen.getByRole("link", { name: "Show credential" })).toHaveAttribute(
    "href",
    "https://nimbus.example/c/1",
  );
  const menu = screen.getByRole("navigation", { name: "Profile sections" });
  expect(
    within(menu)
      .getAllByRole("link")
      .map((a) => a.textContent),
  ).toEqual(["About", "Plans", "Availability", "Programs", "Products"]);
});

it("leaves out what a partial profile does not hold", () => {
  renderProfile({ ...bare, consultationPlans: [consultation] });
  expect(headings()).toEqual([
    "Plans",
    "Book a session",
    "How booking works",
    "Reviews",
  ]);
  expect(screen.queryByRole("blockquote")).toBeNull();
});

it("tells a learner how this expert takes bookings, and nothing while paused", () => {
  const steps = () =>
    within(screen.getByRole("region", { name: "How booking works" }))
      .getAllByRole("listitem")
      .map((item) => item.querySelector("p")?.textContent);
  const { unmount } = renderProfile(full);
  expect(steps()).toEqual([
    "Pick a time",
    "Pay securely",
    "Join the video call",
  ]);
  unmount();
  const asked = renderProfile({ ...full, bookingMode: "REQUEST" });
  expect(steps()[1]).toBe("Pay once it’s confirmed");
  asked.unmount();
  renderProfile({ ...full, isAcceptingRequests: false });
  expect(headings()).not.toContain("How booking works");
  expect(headings()).not.toContain("Usually available");
});

it("shows no weekly hours for an expert who picks single dates", () => {
  renderProfile({ ...full, scheduleType: "CUSTOM" });
  expect(headings()).not.toContain("Usually available");
});

it("still offers the panel and the empty reviews on an almost empty profile", () => {
  renderProfile(bare);
  expect(headings()).toEqual(["Book a session", "Reviews"]);
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(
    screen.getByText("No one-to-one sessions to book right now."),
  ).toBeInTheDocument();
  expect(screen.getByText("Not enough ratings yet")).toBeInTheDocument();
  expect(
    screen.getByText("Been to a session? Say how it went."),
  ).toBeInTheDocument();
  expect(screen.queryByRole("img", { name: "Verified" })).not.toBeNull();
});

it("choosing a plan row selects its plan", () => {
  const review = { ...consultation, id: "c2", title: "Resume review" };
  renderProfile({ ...full, consultationPlans: [consultation, review] });
  fireEvent.click(
    screen.getByRole("button", { name: "Choose Resume review", hidden: true }),
  );
  expect(mockReplace).toHaveBeenLastCalledWith(
    "/explore/experts/cp-1?tab=consultation&plan=c2",
  );
});

it("marks the section being read, and the first one until it is reached", async () => {
  const tops: Record<string, number> = { about: 500, plans: 900 };
  for (const id of Object.keys(tops)) {
    const el = document.createElement("div");
    el.id = id;
    el.getBoundingClientRect = () => ({ top: tops[id] }) as DOMRect;
    document.body.appendChild(el);
  }
  render(
    <SectionMenu
      label="Profile sections"
      items={[
        { id: "about", label: "About" },
        { id: "plans", label: "Plans" },
      ]}
    />,
  );
  const active = () =>
    screen
      .getAllByRole("link")
      .find((a) => a.getAttribute("aria-current") === "true")?.textContent;
  const scroll = async () =>
    act(async () => {
      fireEvent.scroll(window);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

  await scroll();
  expect(active()).toBe("About");

  tops.about = -500;
  tops.plans = 100;
  await scroll();
  expect(active()).toBe("Plans");

  tops.about = 500;
  tops.plans = 900;
  await scroll();
  expect(active()).toBe("About");
});
