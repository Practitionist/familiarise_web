/**
 * @vitest-environment jsdom
 */

/**
 * The pricing tabs as an operator sees them: fees as percentages with one
 * session priced by the server, an approval at once behind a typed confirm,
 * the discount form's locked fields, and trial
 * pricing's Save.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard/admin/referral-credits",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      role: "ADMIN",
      viewerId: "admin-1",
      can: (surface: string) =>
        mockSurfaces === "all" || mockSurfaces.includes(surface),
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
  useIsDesktop: () => true,
}));

import { HeldReferralsPanel } from "../../components/dashboard/backoffice/referrals/HeldReferralsPanel";
import { ProgramEconomicsTab } from "../../components/dashboard/backoffice/referrals/ProgramEconomicsTab";
import { DiscountCodeForm } from "../../components/dashboard/backoffice/pricing/DiscountCodeForm";
import { DiscountCodesTab } from "../../components/dashboard/backoffice/pricing/DiscountCodesTab";
import { FeeScheduleTab } from "../../components/dashboard/backoffice/pricing/FeeScheduleTab";
import { TrialPricingTab } from "../../components/dashboard/backoffice/pricing/TrialPricingTab";
import type { DiscountCodeRow } from "../../lib/backoffice/discount-codes";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";
import { FEE_SCHEDULE_APPROVE_SHAPE } from "../../lib/backoffice/fee-schedule-approval";
import { z } from "zod";

interface Reply {
  status?: number;
  body: unknown;
}
let requests: { url: string; init?: RequestInit }[] = [];

/** Serves each request from `answer`; a reply's status defaults to 200. */
function serve(answer: (url: string, init?: RequestInit) => Reply) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    const { status = 200, body } = answer(url, init);
    const response = {
      ok: status < 400,
      status,
      json: async () => body,
      headers: { get: () => null },
      clone: () => response,
    };
    return response;
  }) as unknown as typeof fetch;
}

const sent = (method: string) =>
  requests
    .filter((r) => r.init?.method === method)
    .map((r) => ({ url: r.url, body: JSON.parse(String(r.init?.body)) }));

function renderWithQuery(ui: React.ReactElement) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}

const originalFetch = global.fetch;
beforeEach(() => {
  mockSurfaces = "all";
  window.history.replaceState(null, "", "/dashboard/admin/referral-credits");
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("Fee schedule", () => {
  const person = { id: "admin-2", name: "Bela Shah", email: "b@example.test" };
  const page = {
    schedules: [
      {
        id: "sched-1",
        marketplaceBps: 1250,
        ownLinkBps: 500,
        effectiveFrom: "2026-12-20T00:00:00.000Z",
        approvedAt: null,
        createdAt: "2026-12-09T00:00:00.000Z",
        reason: "New rates",
        maker: person,
        checker: null,
      },
    ],
    active: { marketplaceBps: 1250, ownLinkBps: 500 },
    example: {
      sessionPaise: 100_000,
      gstPaise: 18_000,
      marketplace: { platformFeePaise: 12_500, expertReceivesPaise: 87_500 },
      ownLink: { platformFeePaise: 5_000, expertReceivesPaise: 95_000 },
    },
    total: 1,
    page: 1,
    limit: 20,
  };

  it("shows each fee as a percentage and never in basis points", async () => {
    serve(() => ({ body: page }));
    renderWithQuery(<FeeScheduleTab />);
    expect(
      await screen.findByText(
        "Fees in force now: 12.5% marketplace, 5% own link",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("12.5% marketplace, 5% own link").length,
    ).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/bps|basis point|1250/i);
  });

  it("prices one session with the figures the server returned, for each rate", async () => {
    serve(() => ({ body: page }));
    renderWithQuery(<FeeScheduleTab />);
    expect(
      await screen.findByText(
        "On a ₹1,000 session: platform fee ₹125, GST ₹180, the expert receives ₹875.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Booked through the expert's own link: platform fee ₹50, GST ₹180, the expert receives ₹950.",
      ),
    ).toBeInTheDocument();
  });

  it("shows one example line when both rates charge the same, and none when the server sends none", async () => {
    serve(() => ({
      body: {
        ...page,
        example: { ...page.example, ownLink: page.example.marketplace },
      },
    }));
    const { unmount } = renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/On a ₹1,000 session/);
    expect(screen.queryByText(/own link: platform fee/)).toBeNull();
    unmount();

    serve(() => ({ body: { ...page, example: null } }));
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    expect(screen.queryByText(/On a ₹1,000 session/)).toBeNull();
  });

  it("names no second approver, checker or committee, whatever ADMIN rows exist", async () => {
    serve(() => ({ body: page }));
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    expect(screen.getAllByText("Not approved yet").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(
      /second admin|another admin|second approver|checker|committee|24 hours/i,
    );
    expect(
      screen.getByLabelText("Reason *").getAttribute("placeholder"),
    ).not.toMatch(/committee/i);
    fireEvent.click(screen.getAllByRole("button", { name: /Approve/ })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).not.toMatch(/another admin|proposed it/i);
  });

  it("approves at once only after the typed confirm, sending what the route's schema takes", async () => {
    serve((_url, init) =>
      init?.method === "POST" ? { body: { schedule: {} } } : { body: page },
    );
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    fireEvent.click(screen.getAllByRole("button", { name: /Approve/ })[0]);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("note")).toHaveTextContent(
      /Orders placed from .* or from your approval if that time has passed, are charged these fees\. Earlier orders keep the fees they were quoted\./,
    );
    const confirm = dialog.getByRole("button", { name: "Approve schedule" });
    fireEvent.change(dialog.getByLabelText("Why you are approving"), {
      target: { value: "Checked the new rates" },
    });
    expect(confirm).toBeDisabled();
    fireEvent.change(dialog.getByLabelText(/to confirm/), {
      target: { value: "APPROVE" },
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    const [{ url, body }] = sent("POST");
    expect(url).toBe("/api/admin/fee-schedules/sched-1/approve");
    expect(body).toMatchObject({ confirm: "APPROVE" });
    expect(
      z
        .object(FEE_SCHEDULE_APPROVE_SHAPE)
        .extend({ reason: opsReasonSchema })
        .strict()
        .safeParse(body).success,
    ).toBe(true);
  });

  it("starts the propose form at the fees in force, and proposes them when left untouched", async () => {
    const inForce = {
      ...page,
      active: { marketplaceBps: 2000, ownLinkBps: 1000 },
    };
    serve((_url, init) =>
      init?.method === "POST" ? { status: 201, body: {} } : { body: inForce },
    );
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText("Fees in force now: 20% marketplace, 10% own link");
    expect(screen.getByLabelText("Marketplace fee (%)")).toHaveValue("20");
    expect(screen.getByLabelText("Own-link fee (%)")).toHaveValue("10");

    fireEvent.change(screen.getByLabelText("Effective from (IST) *"), {
      target: { value: "2099-01-01T10:00" },
    });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Restating the current fees" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Propose schedule" }));
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    expect(sent("POST")[0].body).toMatchObject({
      marketplaceBps: 2000,
      ownLinkBps: 1000,
    });
  });

  it("takes a percentage and submits exact basis points", async () => {
    serve((_url, init) =>
      init?.method === "POST" ? { status: 201, body: {} } : { body: page },
    );
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    fireEvent.change(screen.getByLabelText("Marketplace fee (%)"), {
      target: { value: "12.5" },
    });
    fireEvent.change(screen.getByLabelText("Own-link fee (%)"), {
      target: { value: "4.25" },
    });
    fireEvent.change(screen.getByLabelText("Effective from (IST) *"), {
      target: { value: "2099-01-01T10:00" },
    });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Agreed rates for the new year" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Propose schedule" }));
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    expect(sent("POST")[0]).toEqual({
      url: "/api/admin/fee-schedules",
      body: {
        marketplaceBps: 1250,
        ownLinkBps: 425,
        effectiveFrom: "2099-01-01T04:30:00.000Z",
        reason: "Agreed rates for the new year",
      },
    });
  });

  it("refuses a third decimal place instead of rounding it", async () => {
    serve(() => ({ body: page }));
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    fireEvent.change(screen.getByLabelText("Marketplace fee (%)"), {
      target: { value: "12.555" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Propose schedule" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The marketplace fee is a percentage from 0 to 50 with at most two decimal places.",
    );
    expect(sent("POST")).toHaveLength(0);
  });

  it("shows a viewer who cannot manage fees no propose form and no Approve", async () => {
    mockSurfaces = ["payments.read"];
    serve(() => ({ body: page }));
    renderWithQuery(<FeeScheduleTab />);
    await screen.findByText(/Fees in force now: 12\.5%/);
    expect(screen.queryByText("Propose a schedule")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });
});

describe("Discount codes", () => {
  const code = (overrides: Partial<DiscountCodeRow> = {}): DiscountCodeRow => ({
    id: "0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b",
    code: "WELCOME10",
    description: "Welcome offer",
    discountType: "PERCENTAGE",
    percentBps: 1000,
    amountPaise: null,
    currency: "INR",
    isActive: true,
    expiresAt: null,
    maxUses: 100,
    currentUses: 0,
    maxDiscountPaise: 30_000,
    referencedByPayment: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  });
  const LOCKED_LINE =
    "This code has been used, so its code, type and value can no longer change.";

  it.each([
    ["a counted use", { currentUses: 3 }],
    ["a payment that references it", { referencedByPayment: true }],
  ])(
    "shows the code, type and value read-only after %s, with one line saying why",
    (_name, overrides) => {
      serve(() => ({ body: {} }));
      renderWithQuery(
        <DiscountCodeForm code={code(overrides)} onClose={vi.fn()} />,
      );
      expect(screen.getByText(LOCKED_LINE)).toBeInTheDocument();
      expect(screen.getByLabelText("Code *")).toBeDisabled();
      expect(screen.getByLabelText("Type *")).toBeDisabled();
      expect(screen.getByLabelText("Percent off *")).toBeDisabled();
      for (const label of [
        "What it is for",
        "Most it takes off (₹)",
        "Use limit",
        "Expires (IST)",
        "Reason *",
      ]) {
        expect(screen.getByLabelText(label)).toBeEnabled();
      }
    },
  );

  it("leaves every field open on a code no one has used, and on a new code", () => {
    serve(() => ({ body: {} }));
    const { unmount } = renderWithQuery(
      <DiscountCodeForm code={code()} onClose={vi.fn()} />,
    );
    expect(screen.queryByText(LOCKED_LINE)).toBeNull();
    expect(screen.getByLabelText("Code *")).toBeEnabled();
    expect(screen.getByLabelText("Type *")).toBeEnabled();
    expect(screen.getByLabelText("Percent off *")).toBeEnabled();
    unmount();

    renderWithQuery(<DiscountCodeForm code={null} onClose={vi.fn()} />);
    expect(
      screen.getByRole("heading", { name: "New discount code" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Code *")).toHaveValue("");
  });

  it("an edit of a used code sends only the changed field, as a PATCH", async () => {
    const onClose = vi.fn();
    serve(() => ({ body: {} }));
    renderWithQuery(
      <DiscountCodeForm code={code({ currentUses: 3 })} onClose={onClose} />,
    );
    fireEvent.change(screen.getByLabelText("Use limit"), {
      target: { value: "50" },
    });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Campaign cut short" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent("PATCH")).toEqual([
      {
        url: "/api/admin/discount-codes/0193a1b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b",
        body: { maxUses: 50, reason: "Campaign cut short" },
      },
    ]);
  });

  it("shows the route's refusal in the form and keeps it open", async () => {
    const onClose = vi.fn();
    serve(() => ({
      status: 409,
      body: {
        code: "CODE_CHANGED",
        error: "This code was changed by someone else. Reload and try again.",
      },
    }));
    renderWithQuery(<DiscountCodeForm code={code()} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Use limit"), {
      target: { value: "50" },
    });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Campaign cut short" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This code was changed by someone else. Reload and try again.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("lists what each code gives, its uses, and its state, with Pause or Resume by state", async () => {
    serve(() => ({
      body: {
        codes: [
          code(),
          code({
            id: "c-2",
            code: "FLAT200",
            description: "",
            discountType: "FIXED_AMOUNT",
            percentBps: null,
            amountPaise: 20_000,
            maxDiscountPaise: null,
            maxUses: null,
            currentUses: 12,
            isActive: false,
          }),
        ],
        total: 2,
        page: 1,
        limit: 20,
      },
    }));
    renderWithQuery(<DiscountCodesTab />);
    const first = (await screen.findAllByText("WELCOME10"))[0].closest("tr");
    const second = screen.getAllByText("FLAT200")[0].closest("tr");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    if (!first || !second) return;
    expect(within(first).getByText("10% off, up to ₹300")).toBeInTheDocument();
    expect(within(first).getByText("0 of 100")).toBeInTheDocument();
    expect(within(first).getByText("Never")).toBeInTheDocument();
    expect(within(first).getByText("Active")).toBeInTheDocument();
    expect(
      within(first).getByRole("button", { name: "Pause" }),
    ).toBeInTheDocument();
    expect(within(second).getByText("₹200 off")).toBeInTheDocument();
    expect(within(second).getByText("12")).toBeInTheDocument();
    expect(within(second).getByText("Paused")).toBeInTheDocument();
    expect(
      within(second).getByRole("button", { name: "Resume" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("keeps the search and the state filter in the URL and sends them to the list", async () => {
    window.history.replaceState(
      null,
      "",
      "/dashboard/admin/referral-credits?tab=discount-codes&q=welcome&state=USED_UP&page=2",
    );
    serve(() => ({ body: { codes: [], total: 0, page: 2, limit: 20 } }));
    renderWithQuery(<DiscountCodesTab />);
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    const url = new URL(requests[0].url, "http://test");
    expect(url.pathname).toBe("/api/admin/discount-codes");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "welcome",
      state: "USED_UP",
      page: "2",
      limit: "20",
    });
    expect(
      await screen.findByText("Nothing matches these filters"),
    ).toBeInTheDocument();
  });

  it("says there are no codes yet, with New code, when nothing is filtered", async () => {
    serve(() => ({ body: { codes: [], total: 0, page: 1, limit: 20 } }));
    renderWithQuery(<DiscountCodesTab />);
    expect(
      await screen.findByText("No discount codes yet"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /New code/ }));
    expect(
      await screen.findByRole("heading", { name: "New discount code" }),
    ).toBeInTheDocument();
  });
});

describe("Trial pricing", () => {
  const stored = { minTrialPricePaise: 4_900 };

  it("shows the minimum in rupees and keeps Save disabled until the value differs", async () => {
    serve(() => ({ body: stored }));
    renderWithQuery(<TrialPricingTab />);
    expect(
      await screen.findByText("Minimum trial price: ₹49"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "No expert can price a trial session below this; 0 allows free trials.",
      ),
    ).toBeInTheDocument();
    const field = screen.getByLabelText("Minimum trial price (₹)");
    const save = screen.getByRole("button", { name: "Save" });
    expect(field).toHaveValue("49");
    expect(save).toBeDisabled();

    fireEvent.change(field, { target: { value: "99" } });
    expect(save).toBeEnabled();
    fireEvent.change(field, { target: { value: "49.00" } });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: "49.005" } });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: "0" } });
    expect(save).toBeEnabled();
  });

  it("submits exactly what the PATCH expects: paise and the reason", async () => {
    serve((_url, init) =>
      init?.method === "PATCH"
        ? { body: { minTrialPricePaise: 9_950 } }
        : { body: stored },
    );
    renderWithQuery(<TrialPricingTab />);
    fireEvent.change(await screen.findByLabelText("Minimum trial price (₹)"), {
      target: { value: "99.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Give a reason of at least 5 characters.",
    );
    expect(sent("PATCH")).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Raise the minimum for launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent("PATCH")).toHaveLength(1));
    expect(sent("PATCH")[0]).toEqual({
      url: "/api/admin/trial-pricing",
      body: {
        minTrialPricePaise: 9_950,
        reason: "Raise the minimum for launch",
      },
    });
  });

  it.each([
    [
      "FLOOR_CHANGED",
      "The trial-price floor changed while you were editing — reload and try again.",
      "Someone else changed the minimum while you were editing. Check the new amount and save again.",
    ],
    [
      "FLOOR_UNCHANGED",
      "The trial-price floor is already this value.",
      "The minimum is already this amount, so nothing was saved.",
    ],
  ])("renders the 409 %s as a plain message", async (code, error, shown) => {
    serve((_url, init) =>
      init?.method === "PATCH"
        ? { status: 409, body: { code, error } }
        : { body: stored },
    );
    renderWithQuery(<TrialPricingTab />);
    fireEvent.change(await screen.findByLabelText("Minimum trial price (₹)"), {
      target: { value: "99" },
    });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Raise the minimum for launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    expect(document.body.textContent).not.toMatch(/floor/i);
  });
});

describe("Referral tabs", () => {
  const config = {
    id: "singleton",
    isActive: true,
    isPaused: false,
    monthlyBudgetPaise: 500_000,
    currentPeriod: "2026-12",
    currentMonthSpentPaise: 400_000,
    referrerRewardPaise: 30_000,
    discountBps: 1000,
    discountMaxPaise: 30_050,
    redemptionCapBps: 2000,
    minOrderPaise: 50_000,
    creditExpiryDays: 180,
    qualifyWindowDays: 30,
    perCodeLifetimeCap: 50,
    perReferrerYearlyCapPaise: 1_000_000,
    weeklyVestCap: 5,
    expertYearlyReferralCap: 10,
    expertWaiverSessions: 3,
    expertWaiverDays: 90,
    expertReferralBudgetPaise: 0,
    version: 7,
  };

  it("shows the month's spend against the budget as one cap badge, from the two figures the read returns", async () => {
    serve(() => ({ body: { config } }));
    renderWithQuery(<ProgramEconomicsTab />);
    expect(await screen.findByText("₹4,000 of ₹5,000 cap")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/singleton|optimistic/i);
  });

  it("reads the programme's pause from the config's own key", async () => {
    serve(() => ({ body: { config: { ...config, isPaused: true } } }));
    renderWithQuery(<ProgramEconomicsTab />);
    await screen.findByText("₹4,000 of ₹5,000 cap");
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0);
    expect(screen.queryByText("Active")).toBeNull();
  });

  it("saves the programme with the body the route takes", async () => {
    serve((_url, init) =>
      init?.method === "PATCH" ? { body: { config } } : { body: { config } },
    );
    renderWithQuery(<ProgramEconomicsTab />);
    const reward = await screen.findByLabelText("Referrer reward (₹)");
    await waitFor(() => expect(reward).toHaveValue(300));
    expect(screen.getByLabelText("Largest referee discount (₹)")).toHaveValue(
      300.5,
    );
    fireEvent.change(reward, { target: { value: "350" } });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Raise the reward for the new year" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save programme" }));
    await waitFor(() => expect(sent("PATCH")).toHaveLength(1));
    expect(sent("PATCH")[0]).toEqual({
      url: "/api/admin/referrals/config",
      body: {
        expectedVersion: 7,
        isPaused: false,
        monthlyBudgetPaise: 500_000,
        referrerRewardPaise: 35_000,
        discountBps: 1000,
        discountMaxPaise: 30_050,
        redemptionCapBps: 2000,
        minOrderPaise: 50_000,
        reason: "Raise the reward for the new year",
      },
    });
  });

  it("shows the two shares as percentages and submits the basis points a typed percentage names", async () => {
    serve(() => ({ body: { config } }));
    renderWithQuery(<ProgramEconomicsTab />);
    const discount = await screen.findByLabelText("Referee discount (%)");
    await waitFor(() => expect(discount).toHaveValue(10));
    expect(screen.getByLabelText("Redemption cap (%)")).toHaveValue(20);
    expect(document.body.textContent).not.toMatch(/bps|basis point/i);

    fireEvent.change(discount, { target: { value: "12.5" } });
    fireEvent.change(screen.getByLabelText("Reason *"), {
      target: { value: "Raise the discount for the new year" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save programme" }));
    await waitFor(() => expect(sent("PATCH")).toHaveLength(1));
    expect(sent("PATCH")[0].body).toMatchObject({
      discountBps: 1250,
      redemptionCapBps: 2000,
    });
  });

  it.each(["12.345", "101", "-5"])(
    "refuses the share %j and sends nothing",
    async (typed) => {
      serve(() => ({ body: { config } }));
      renderWithQuery(<ProgramEconomicsTab />);
      const cap = await screen.findByLabelText("Redemption cap (%)");
      await waitFor(() => expect(cap).toHaveValue(20));
      fireEvent.change(cap, { target: { value: typed } });
      fireEvent.change(screen.getByLabelText("Reason *"), {
        target: { value: "Change the redemption cap" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save programme" }));
      expect(
        await screen.findByText(
          "Percentages must be between 0 and 100, with at most two decimals.",
        ),
      ).toBeInTheDocument();
      expect(sent("PATCH")).toHaveLength(0);
    },
  );

  const held = {
    data: [
      {
        id: "ref-1",
        heldAt: "2026-12-08T04:00:00.000Z",
        heldReason: "SAME_IP",
        signedUpAt: "2026-12-01T04:00:00.000Z",
        qualifiedAt: null,
        referredUser: { id: "user-friend", name: "Ira Sen", email: "i@x.test" },
        referralCode: {
          code: "ASHA50",
          user: { id: "user-asha", name: "Asha Rao", email: "a@x.test" },
        },
        qualifyingPayment: null,
      },
    ],
    total: 1,
    page: 1,
    limit: 25,
    totalPages: 1,
  };

  it("links the referrer and the referred friend to their User 360 pages", async () => {
    serve(() => ({ body: held }));
    renderWithQuery(<HeldReferralsPanel />);
    const referrer = (await screen.findAllByText("Asha Rao"))[0].closest("a");
    expect(referrer).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-asha",
    );
    expect(screen.getAllByText("Ira Sen")[0].closest("a")).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-friend",
    );
    expect(requests[0].url).toBe("/api/admin/referrals/held?page=1&limit=25");
  });

  it("shows a viewer who cannot open Users the names without links", async () => {
    mockSurfaces = ["referrals.manage"];
    serve(() => ({ body: held }));
    renderWithQuery(<HeldReferralsPanel />);
    expect((await screen.findAllByText("Asha Rao"))[0].closest("a")).toBeNull();
  });

  it("releases a held referral with the decision and the reason", async () => {
    serve(() => ({ body: held }));
    renderWithQuery(<HeldReferralsPanel />);
    fireEvent.click(
      (await screen.findAllByRole("button", { name: /Release/ }))[0],
    );
    fireEvent.change(await screen.findByLabelText("Reason *"), {
      target: { value: "Same household, genuine friend" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Release" }));
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    expect(sent("POST")[0]).toEqual({
      url: "/api/admin/referrals/held/ref-1",
      body: { decision: "RELEASE", reason: "Same household, genuine friend" },
    });
  });
});
