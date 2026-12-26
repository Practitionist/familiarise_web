/**
 * One top-up attempt carries one idempotency key, so the route replays its
 * order instead of minting a second: the key is kept across presses of
 * Continue for the same amount, and renewed when the amount changes, after the
 * route answers that the top-up is no longer payable, or when the dialog closes.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: {
        name: "Asha Rao",
        email: "asha@example.test",
        phone: "+919800000000",
      },
    },
  }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
}));
vi.mock("@/app/checkout/plans/utils", () => ({
  loadScript: vi.fn(async () => true),
}));

vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
}));

import { WalletTab } from "@/app/dashboard/organization/[orgId]/billing/WalletTab";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});

/** The initiation answers in order; each press of Continue takes the next. */
let initiationAnswers: Array<ReturnType<typeof json>> = [];
let initiationBodies: Array<{
  amountPaise: number;
  clientIdempotencyKey?: string;
}> = [];

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }),
  });
  initiationBodies = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/wallet/top-ups") && init?.method === "POST") {
      initiationBodies.push(JSON.parse(String(init.body)));
      return initiationAnswers.shift() ?? json(500, { error: "down" });
    }
    return json(200, {
      billingAccount: {
        id: "ba-1",
        currency: "INR",
        walletBalancePaise: 0,
        minBalancePaise: null,
      },
      ledger: [],
      pendingTopUps: [],
      meta: { total: 0, page: 1, perPage: 20 },
    });
  }) as unknown as typeof fetch;
});

async function openTopUp() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WalletTab orgId="org-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add money" }));
}

async function pressContinue() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  });
  await screen.findByRole("button", { name: "Continue" });
}

const gatewayDown = () => json(502, { error: "Payment gateway unavailable" });

it("two presses for the same ₹1,500 attempt send the same key", async () => {
  initiationAnswers = [gatewayDown(), gatewayDown()];
  await openTopUp();
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "1500" },
  });

  await pressContinue();
  await pressContinue();

  expect(initiationBodies).toHaveLength(2);
  expect(initiationBodies[0]).toMatchObject({ amountPaise: 150_000 });
  expect(initiationBodies[0].clientIdempotencyKey).toMatch(UUID);
  expect(initiationBodies[1].clientIdempotencyKey).toBe(
    initiationBodies[0].clientIdempotencyKey,
  );
});

it("a changed amount is a new attempt with a new key", async () => {
  initiationAnswers = [gatewayDown(), gatewayDown()];
  await openTopUp();
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "1500" },
  });
  await pressContinue();
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "2000" },
  });
  await pressContinue();

  expect(initiationBodies[1]).toMatchObject({ amountPaise: 200_000 });
  expect(initiationBodies[1].clientIdempotencyKey).toMatch(UUID);
  expect(initiationBodies[1].clientIdempotencyKey).not.toBe(
    initiationBodies[0].clientIdempotencyKey,
  );
});

it("after the route says the top-up is no longer payable, the buyer reads why and the next press is a new attempt", async () => {
  initiationAnswers = [
    json(409, {
      error: "This top-up is no longer payable",
      code: "TOPUP_NOT_PENDING",
    }),
    gatewayDown(),
  ];
  await openTopUp();
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "1500" },
  });

  await pressContinue();
  expect(document.body.textContent).toContain(
    "This payment has already gone through or has closed. Check what is in the wallet before you add money again.",
  );
  await pressContinue();

  expect(initiationBodies[1].clientIdempotencyKey).toMatch(UUID);
  expect(initiationBodies[1].clientIdempotencyKey).not.toBe(
    initiationBodies[0].clientIdempotencyKey,
  );
});

it("closing the dialog ends the attempt, so reopening it starts a new key", async () => {
  initiationAnswers = [gatewayDown(), gatewayDown()];
  await openTopUp();
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "1500" },
  });
  await pressContinue();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add money" }));
  fireEvent.change(screen.getByLabelText("Amount"), {
    target: { value: "1500" },
  });
  await pressContinue();

  expect(initiationBodies[1].clientIdempotencyKey).toMatch(UUID);
  expect(initiationBodies[1].clientIdempotencyKey).not.toBe(
    initiationBodies[0].clientIdempotencyKey,
  );
});
