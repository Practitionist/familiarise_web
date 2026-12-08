/**
 * The new-contract dialog defaults "Effective from" to today's IST date, and
 * what it sends parses through the route's schema to that day's UTC midnight.
 */
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import OrgContractsPage from "@/app/dashboard/organization/[orgId]/contracts/page";
import { CreateContractBodySchema } from "@/schemas/contracts";

// Next's React has `use`; jest's React 18 does not, so the page's params read is stubbed.
jest.mock("react", () => ({
  ...jest.requireActual<typeof import("react")>("react"),
  use: () => ({ orgId: "org-1" }),
}));

jest.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));

const posted: unknown[] = [];
const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  const json = (body: unknown) => ({ ok: true, json: async () => body });
  if (init?.method === "POST") {
    posted.push(JSON.parse(String(init.body)));
    return json({ contract: { id: "c-1" } });
  }
  if (url.endsWith("/billing-account")) {
    return json({ billingAccount: { id: "ba-1", fundingSource: "INVOICE" } });
  }
  return json({ data: [] });
});

beforeEach(() => {
  // A desktop viewport, so the responsive modal renders as a dialog.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  posted.length = 0;
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

it("defaults the start to today's IST date at 01:30 IST and sends that day", async () => {
  // 01:30 IST on 8 December is still 7 December in UTC.
  jest.useFakeTimers({
    now: new Date("2026-12-07T20:00:00.000Z"),
    advanceTimers: true,
  });
  const params = Promise.resolve({ orgId: "org-1" });
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgContractsPage params={params} />
      </QueryClientProvider>,
    );
  });

  fireEvent.click(await screen.findByRole("button", { name: /New Contract/ }));
  const from = (await screen.findByLabelText(
    /Effective from/,
  )) as HTMLInputElement;
  expect(from.value).toBe("2026-12-08");

  fireEvent.click(screen.getByRole("button", { name: /^Create/ }));
  await waitFor(() => expect(posted).toHaveLength(1));
  const body = CreateContractBodySchema.parse(posted[0]);
  expect(body.effectiveFrom).toEqual(new Date("2026-12-08T00:00:00.000Z"));
});
