/**
 * The mentorship page's trial action and the paid trial's checkout once it can
 * no longer be paid: each state names itself and leads to the next step, and a
 * new trial is offered only when the learner could book one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const db = vi.hoisted(() => ({
  trial: { findUnique: vi.fn(), findFirst: vi.fn() },
  payment: { findFirst: vi.fn() },
  bookingStatusHistory: { findFirst: vi.fn() },
}));
// The section menu watches scrolling, which jsdom cannot.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/lib/prisma", () => ({ default: db }));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async () => ({
    user: { id: "u-1", learnerProfileId: "lp-1", timezone: "UTC" },
  })),
  getOptionalSession: vi.fn(),
}));
vi.mock("@/lib/trials/pay-link", () => ({
  needsTrialPayLinkRemint: () => false,
  remintTrialPayLink: vi.fn(),
}));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({
    formatBuyerPriceLabel: (paise: number) => `₹${paise / 100}`,
  }),
  BuyerPrice: () => null,
}));
import TrialCheckoutPage from "@/app/checkout/plans/trial/[trialId]/page";
import { MentorshipDetails } from "@/app/explore/programs/plans/mentorships/[mentorshipPlanId]/components/MentorshipDetails";
import { TRIAL_LAPSED_REASON } from "@/lib/trials/eligibility";
import { trialOfferFor, type TrialOffer } from "@/lib/trials/plan-offer";

const plan = {
  id: "plan-1",
  title: "Backend mentorship",
  trialEnabled: true,
  trialPricePaise: 0,
  trialDurationMinutes: 30,
  status: "PUBLISHED",
  visibility: "PUBLIC",
  archivedAt: null,
  organizationId: null,
  expertProfileId: "cp-1",
  expertProfile: {
    id: "cp-1",
    isAcceptingRequests: true,
    verificationStatus: "VERIFIED",
    deletedAt: null,
    user: { name: "Asha" },
  },
};
const learner = { learnerProfileId: "lp-1", expertProfileId: null };
const TRIAL_LINK = "/explore/experts/cp-1?action=trial&plan=plan-1";
/** The address every link of this name shares: a page may offer an action twice. */
const href = (name: string | RegExp) => {
  const [first, ...rest] = screen
    .getAllByRole("link", { name })
    .map((link) => link.getAttribute("href"));
  expect(rest.filter((other) => other !== first)).toEqual([]);
  return first;
};

beforeEach(() => {
  db.trial.findFirst.mockResolvedValue(null);
  db.bookingStatusHistory.findFirst.mockResolvedValue(null);
});

describe("whether a plan offers this viewer a trial", () => {
  const offer = (change: object, viewer: typeof learner | null = learner) =>
    trialOfferFor(db as never, { ...plan, ...change } as never, viewer);

  it("is open to a guest and to a learner with no trial of this expert", async () => {
    expect(await offer({}, null)).toBe("open");
    expect(await offer({})).toBe("open");
  });

  it("is held once the learner has a live or delivered trial with the expert", async () => {
    db.trial.findFirst.mockResolvedValue({ id: "t-0" });
    expect(await offer({})).toBe("held");
  });

  it("is paused while the expert takes no new bookings", async () => {
    expect(
      await offer({
        expertProfile: { ...plan.expertProfile, isAcceptingRequests: false },
      }),
    ).toBe("paused");
  });

  it.each([
    ["trials are off", { trialEnabled: false }],
    ["the plan is a draft", { status: "DRAFT" }],
    ["the plan is archived", { archivedAt: new Date() }],
    [
      "the plan is only for an organisation's members",
      { visibility: "ORG_ONLY" },
    ],
    ["the viewer is the expert", { expertProfileId: "cp-me" }],
  ])("is none when %s", async (_why, change) => {
    expect(
      await offer(change, {
        learnerProfileId: null,
        expertProfileId: "cp-me",
      } as never),
    ).toBeNull();
  });
});

describe("the mentorship page's booking card", () => {
  const show = (offer: TrialOffer | null, change = {}, fullyBooked = false) =>
    render(
      <MentorshipDetails
        plan={{ ...plan, ...change } as never}
        fullyBooked={fullyBooked}
        trialOffer={offer}
      />,
    );

  it("books a free trial of this plan through the expert's page", () => {
    show("open");
    expect(href("Book a free 30-minute trial")).toBe(TRIAL_LINK);
    expect(href("Start mentorship")).toContain("/checkout/plans/mentorship/");
    expect(
      screen.getByText(/doesn’t start the mentorship/),
    ).toBeInTheDocument();
  });

  it("names a paid trial's price and length", () => {
    show("open", { trialPricePaise: 49_900, trialDurationMinutes: 45 });
    expect(href("Book a 45-minute trial for ₹499")).toBe(TRIAL_LINK);
  });

  it.each([
    ["held", /already booked or had a trial with Asha/],
    ["paused", /isn’t taking new trials right now/],
  ] as const)("says why there is no trial to book (%s)", (offer, why) => {
    show(offer);
    expect(screen.queryByRole("link", { name: /trial/i })).toBeNull();
    expect(screen.getAllByText(why).length).toBeGreaterThan(0);
    expect(screen.queryByText("Trial available")).toBeNull();
  });

  it("offers none when trials are off, or the mentorship is fully booked", () => {
    const { unmount } = show(null);
    expect(screen.queryByText(/trial/i)).toBeNull();
    unmount();
    show("open", {}, true);
    expect(screen.queryByText(/trial/i)).toBeNull();
  });
});

describe("a trial's checkout that can no longer be paid", () => {
  const visit = async (change: object) => {
    db.trial.findUnique.mockResolvedValue({
      id: "t-1",
      status: "SCHEDULED",
      paymentDueAt: null,
      pendingPaymentUrl: null,
      mentorshipPlanId: "plan-1",
      learnerProfileId: "lp-1",
      learnerProfile: { userId: "u-1" },
      mentorshipPlan: plan,
      appointment: {
        id: "appt-1",
        deletedAt: null,
        occurrences: [],
        payments: [],
      },
      ...change,
    });
    render(
      await TrialCheckoutPage({ params: Promise.resolve({ trialId: "t-1" }) }),
    );
  };
  const APPOINTMENT = "/dashboard/learner/lp-1/appointments/appt-1";

  it("a booked trial says so and opens it", async () => {
    await visit({});
    expect(screen.getByText("Your trial is booked")).toBeVisible();
    expect(href("View your trial")).toBe(APPOINTMENT);
    expect(screen.queryByText("Trial unavailable")).toBeNull();
    expect(db.trial.findFirst).not.toHaveBeenCalled();
  });

  it("a trial that has taken place opens it too", async () => {
    await visit({ status: "COMPLETED" });
    expect(screen.getByText("This trial has taken place")).toBeVisible();
    expect(href("View your trial")).toBe(APPOINTMENT);
  });

  it("a lapsed trial offers the same expert and mentorship again", async () => {
    db.bookingStatusHistory.findFirst.mockResolvedValue({ id: "h-1" });
    await visit({ status: "CANCELLED" });
    expect(screen.getByText("The payment window closed")).toBeVisible();
    expect(href("Check trial availability")).toBe(TRIAL_LINK);
    expect(db.bookingStatusHistory.findFirst.mock.calls[0][0].where).toEqual({
      entity: "TRIAL",
      entityId: "t-1",
      toStatus: "CANCELLED",
      reason: TRIAL_LAPSED_REASON,
    });
  });

  it("offers no new trial when the learner could not book one", async () => {
    db.trial.findFirst.mockResolvedValue({ id: "t-2" });
    await visit({ status: "CANCELLED" });
    expect(screen.getByText("This trial was cancelled")).toBeVisible();
    expect(screen.queryByRole("link", { name: /availability/ })).toBeNull();
    expect(href("View trial details")).toBe(APPOINTMENT);
  });

  it("a deadline that has passed but is not swept yet reads as closed, never as cancelled", async () => {
    db.trial.findFirst.mockResolvedValue({ id: "t-1" });
    await visit({ status: "AWAITING_PAYMENT", paymentDueAt: new Date(0) });
    expect(screen.getByText("The payment window closed")).toBeVisible();
    expect(screen.queryByRole("link", { name: /availability/ })).toBeNull();
    expect(href("Go to dashboard")).toBe("/dashboard");
  });

  it("a payable trial whose link is not ready asks to try again", async () => {
    await visit({
      status: "AWAITING_PAYMENT",
      paymentDueAt: new Date(Date.now() + 3_600_000),
    });
    expect(screen.getByText("The payment link isn't ready")).toBeVisible();
    expect(href("Try again")).toBe("/checkout/plans/trial/t-1");
  });
});
