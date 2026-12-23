/**
 * @vitest-environment jsdom
 */

/**
 * An expiry day typed on a goodwill credit or a fee waiver is an India day, and
 * the grant lasts until that day ends: 15 January is sent as 00:00 IST on the
 * 16th, whatever zone the browser is in.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";

vi.mock("../../hooks/use-media-query", () => ({
  useMediaQuery: () => true,
  useIsDesktop: () => true,
}));

import { GrantFeeWaiverDialog } from "../../components/dashboard/backoffice/referrals/FeeWaiverDialogs";
import { IssueGoodwillCreditDialog } from "../../components/dashboard/backoffice/referrals/IssueGoodwillCreditDialog";
import { istDayEnd } from "../../lib/backoffice/list-date-range";

// 10:00 IST on 10 January 2027.
const NOW = new Date("2027-01-10T04:30:00.000Z");
// 15 January ends at 00:00 IST on the 16th.
const END_OF_15_JAN = "2027-01-15T18:30:00.000Z";

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const sentBodies = () =>
  mockFetch.mock.calls.map(
    ([, init]) => JSON.parse(String(init.body)) as Record<string, unknown>,
  );

function renderDialog(ui: ReactElement) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {ui}
    </QueryClientProvider>,
  );
}

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toNotFake: ["nextTick", "setImmediate"] });
  mockFetch.mockReset();
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({}),
  });
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => {
  vi.useRealTimers();
  global.fetch = originalFetch;
});

describe("istDayEnd", () => {
  it("is 00:00 IST after the typed day", () => {
    expect(istDayEnd("2027-01-15")?.toISOString()).toBe(END_OF_15_JAN);
  });

  it("is null for a day that is not a real date", () => {
    expect(istDayEnd("2027-02-30")).toBeNull();
    expect(istDayEnd("soon")).toBeNull();
  });
});

describe("Issue goodwill credit", () => {
  function fill(expires: string) {
    renderDialog(<IssueGoodwillCreditDialog open onOpenChange={vi.fn()} />);
    type("User ID or email *", "learner@example.test");
    type("Amount (₹) *", "500");
    type("Expires on (optional)", expires);
    type("Reason *", "Goodwill for a missed session");
    fireEvent.click(screen.getByRole("button", { name: "Issue credit" }));
  }

  it("sends the end of the typed India day", async () => {
    fill("2027-01-15");
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(sentBodies()[0]).toMatchObject({
      amountPaise: 50_000,
      expiresAt: END_OF_15_JAN,
    });
  });

  it("accepts today, which lasts until tonight", async () => {
    fill("2027-01-10");
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(sentBodies()[0].expiresAt).toBe("2027-01-10T18:30:00.000Z");
  });

  it("refuses a day that has ended", () => {
    fill("2027-01-09");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Expiry date must be today or later.",
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("Grant fee waiver", () => {
  it("sends the end of the typed India day", async () => {
    renderDialog(<GrantFeeWaiverDialog open onOpenChange={vi.fn()} />);
    type(/Expert email, user ID or profile ID/, "expert@example.test");
    type("Expires on (optional)", "2027-01-15");
    type("Reason *", "Fee waiver agreed at onboarding");
    fireEvent.click(screen.getByRole("button", { name: "Grant waiver" }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(sentBodies()[0]).toMatchObject({
      action: "GRANT",
      sessionsGranted: 3,
      expiresAt: END_OF_15_JAN,
    });
  });
});
