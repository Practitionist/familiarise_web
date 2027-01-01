/**
 * Offerings › Co-hosts opens the team an address names and says when offerings
 * are missing; Offerings › Files keeps no list with a removed file in it.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/organization/o1/catalog/cohosts",
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import { CoHosts } from "../../app/dashboard/organization/[orgId]/catalog/cohosts/CoHosts";
import { FilesPanel } from "../../app/dashboard/organization/[orgId]/catalog/files/FilesPanel";
import { materialKeys } from "../../lib/documents/query-keys";

const CATALOG = {
  consultations: [],
  mentorships: [],
  webinars: [
    {
      id: "w1",
      webinars: [],
      title: "Old webinar",
      pricePaise: "49900",
      visibility: "PUBLIC",
      archivedAt: "2026-10-01T00:00:00.000Z",
      expertProfile: { user: { name: "Meera Iyer" } },
      facts: {
        state: "over",
        groups: 0,
        nextAt: null,
        startsAt: null,
        seatsTaken: 0,
        seats: 20,
        people: 0,
      },
    },
  ],
  classes: [],
};
let catalogStatus = 200;
const removed: string[] = [];

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  mockSearch = "";
  catalogStatus = 200;
  removed.length = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "DELETE") {
      removed.push(url);
      return Response.json({});
    }
    if (url.includes("/catalog")) {
      return Response.json(CATALOG, { status: catalogStatus });
    }
    if (url.includes("collaborat")) {
      return Response.json(
        url.includes("orgScope")
          ? {
              data: {
                webinarCollaborations: [],
                classCollaborations: [],
                hostedWebinarPlans: [],
                hostedClassPlans: [],
              },
            }
          : { data: [], viewer: "manager", canManage: true },
      );
    }
    return Response.json({
      organization: { name: "Academy", status: "ACTIVE", canHost: true },
      membership: { role: "OWNER", persona: null, status: "ACTIVE" },
    });
  }) as unknown as typeof fetch;
});

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });
const show = (ui: ReactNode, queryClient = client()) =>
  render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);

it("opens the team of an offering that is off sale, and never offers it for an invitation", async () => {
  mockSearch = "plan=w1";
  const page = show(<CoHosts orgId="o1" />);
  expect(await screen.findByRole("dialog")).toHaveTextContent("Old webinar");
  // The page behind the open team has no picker, because nothing is on sale.
  expect(within(page.container).queryByText("Invite a co-host")).toBeNull();
});

it("says when the offerings can’t be loaded, keeps the teams, and tries again", async () => {
  catalogStatus = 500;
  mockSearch = "plan=w1";
  show(<CoHosts orgId="o1" />);
  expect(
    await screen.findByText(/couldn’t load your webinars and classes/),
  ).toBeInTheDocument();
  expect(await screen.findByText("No co-hosts yet")).toBeInTheDocument();
  catalogStatus = 200;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent("Old webinar");
});

it("forgets an offering’s kept list once a file of it is removed", async () => {
  const queryClient = client();
  const key = materialKeys.offering("webinar", "w1");
  queryClient.setQueryData(key, [{ id: "f1" }]);
  show(
    <FilesPanel
      orgId="o1"
      sellsProducts={false}
      plans={[{ id: "w1", title: "Old webinar", kind: "webinar" }]}
      chosen={null}
      files={[
        {
          id: "f1",
          name: "Slides.pdf",
          size: 1000,
          addedAt: "2026-12-05T06:00:00.000Z",
          offering: "Old webinar",
          scope: "Whole offering",
        },
      ]}
      total={1}
      page={1}
      pageSize={20}
    />,
    queryClient,
  );
  fireEvent.keyDown(
    screen.getByRole("button", { name: "More for Slides.pdf" }),
    { key: "Enter" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await waitFor(() => expect(removed).toHaveLength(1));
  await waitFor(() => expect(queryClient.getQueryData(key)).toBeUndefined());
});
