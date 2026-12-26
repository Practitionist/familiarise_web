/**
 * Contract terms are IST calendar days: the forms default to today's IST
 * date, send each day as 00:00 IST, and read a stored term back as its IST day.
 * A supersession at 01:30 IST therefore starts a term checkout accepts at once.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import ContractPage from "@/app/dashboard/organization/[orgId]/contracts/[contractId]/page";
import RenewContractPage from "@/app/dashboard/organization/[orgId]/contracts/[contractId]/renew/page";
import NewContractPage from "@/app/dashboard/organization/[orgId]/contracts/new/page";
import {
  CreateContractBodySchema,
  SupersedeContractBodySchema,
} from "@/schemas/contracts";

// Next's React has `use`; the installed React 18 does not, so the page's params read is stubbed.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ orgId: "org-1", contractId: "c-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true, orgActive: true, requiresPO: false }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));

// 01:30 IST on 8 December is still 7 December in UTC; 00:00 IST is 18:30 UTC the day before.
const AT_0130_IST = new Date("2026-12-07T20:00:00.000Z");
const IST_MIDNIGHT_DEC_8 = new Date("2026-12-07T18:30:00.000Z");

function contract(over: Record<string, unknown>) {
  return {
    id: "c-1",
    status: "ACTIVE",
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveTo: null,
    paymentTermsDays: 30,
    autoRenew: true,
    signedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    billingAccount: { id: "ba-1", fundingSource: "INVOICE", currency: "INR" },
    purchaseOrder: null,
    programs: [],
    _count: { programs: 0 },
    subscription: null,
    ...over,
  };
}

let contracts: unknown[] = [];
const posted: { url: string; body: unknown }[] = [];
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const json = (body: unknown) => ({ ok: true, json: async () => body });
  if (init?.method && init.method !== "GET") {
    posted.push({ url, body: JSON.parse(String(init.body)) });
    return json({ contract: { id: "c-2" } });
  }
  if (url.endsWith("/contracts/c-1")) {
    return json({
      contract: { ...(contracts[0] as object), locked: false },
      blockers: { livePlaces: 0, unpaidInvoices: 0 },
    });
  }
  if (url.endsWith("/billing-account")) {
    return json({ billingAccount: { id: "ba-1", fundingSource: "INVOICE" } });
  }
  if (url.includes("/contracts")) return json({ data: contracts });
  return json({ data: [] });
});

beforeEach(() => {
  // Radix measures its checkbox and radio controls; jsdom has no observer.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  // A desktop viewport, so the responsive modal renders as a dialog.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  contracts = [];
  posted.length = 0;
  global.fetch = fetchMock as unknown as typeof fetch;
  vi.useFakeTimers({ now: AT_0130_IST, shouldAdvanceTime: true });
});
afterEach(() => vi.useRealTimers());

async function renderPage(Page: typeof ContractPage) {
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page
          params={Promise.resolve({ orgId: "org-1", contractId: "c-1" })}
        />
      </QueryClientProvider>,
    );
  });
}

const press = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));

it("creates a contract starting at 00:00 IST of today's IST date", async () => {
  await renderPage(NewContractPage);
  const from = (await screen.findByLabelText("Starts")) as HTMLInputElement;
  expect(from.value).toBe("2026-12-08");

  await press("Save contract");
  await waitFor(() => expect(posted).toHaveLength(1));
  const body = CreateContractBodySchema.parse(posted[0].body);
  expect(body.effectiveFrom).toEqual(IST_MIDNIGHT_DEC_8);
});

it("changes terms at 01:30 IST with a successor that has already started", async () => {
  contracts = [contract({})];
  await renderPage(RenewContractPage);
  await press("Change terms now");
  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0].url).toMatch(/\/contracts\/c-1\/supersede$/);

  const body = SupersedeContractBodySchema.parse(posted[0].body);
  expect(body.effectiveFrom).toEqual(IST_MIDNIGHT_DEC_8);
  // Sponsored checkout covers a contract whose effectiveFrom is on or before now.
  expect(body.effectiveFrom!.getTime()).toBeLessThanOrEqual(
    AT_0130_IST.getTime(),
  );
});

/** Opens a draft and waits for its stored days to load. */
async function openDraft(days: [string, string]) {
  await renderPage(ContractPage);
  const from = (await screen.findByLabelText("Starts")) as HTMLInputElement;
  const to = screen.getByLabelText(/^Ends/) as HTMLInputElement;
  expect([from.value, to.value]).toEqual(days);
  return { from, to };
}

async function save() {
  await press("Save changes");
  await waitFor(() => expect(posted).toHaveLength(1));
  return posted[0].body as Record<string, unknown>;
}

it("reads a stored term back as its IST days", async () => {
  contracts = [
    contract({
      status: "DRAFT",
      effectiveFrom: IST_MIDNIGHT_DEC_8.toISOString(),
      effectiveTo: "2027-12-07T18:30:00.000Z",
    }),
  ];
  await openDraft(["2026-12-08", "2027-12-08"]);
  expect(
    screen.getByRole("heading", {
      name: "8 December 2026 to 8 December 2027",
    }),
  ).toBeTruthy();
});

it("leaves a legacy UTC-midnight term alone when only the payment terms change", async () => {
  contracts = [
    contract({
      status: "DRAFT",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: "2027-12-08T00:00:00.000Z",
    }),
  ];
  await openDraft(["2026-01-01", "2027-12-08"]);
  fireEvent.change(screen.getByLabelText("Days to pay an invoice"), {
    target: { value: "45" },
  });

  const body = await save();
  expect(body.paymentTermsDays).toBe(45);
  expect(body).not.toHaveProperty("effectiveFrom");
  expect(body).not.toHaveProperty("effectiveTo");
});

it("sends only the day the operator changed, as 00:00 IST", async () => {
  contracts = [
    contract({
      status: "DRAFT",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      effectiveTo: "2027-12-08T00:00:00.000Z",
    }),
  ];
  const { to } = await openDraft(["2026-01-01", "2027-12-08"]);
  fireEvent.change(to, { target: { value: "2027-12-31" } });

  const body = await save();
  expect(body).not.toHaveProperty("effectiveFrom");
  expect(body.effectiveTo).toBe("2027-12-30T18:30:00.000Z");
});

it("keeps a legacy end when a change leaves it unchanged", async () => {
  contracts = [contract({ effectiveTo: "2027-12-08T00:00:00.000Z" })];
  await renderPage(RenewContractPage);
  fireEvent.click(
    await screen.findByRole("radio", { name: /Change the terms now/ }),
  );
  await press("Change terms now");
  await waitFor(() => expect(posted).toHaveLength(1));
  // The route keeps the old end when an amendment sends none.
  expect(posted[0].body).not.toHaveProperty("effectiveTo");
  expect(posted[0].body).toMatchObject({
    effectiveFrom: IST_MIDNIGHT_DEC_8.toISOString(),
  });
});
