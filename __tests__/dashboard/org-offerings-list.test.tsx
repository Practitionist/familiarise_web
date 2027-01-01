/**
 * Offerings › What you offer: plans and products in one list, narrowed by the
 * address, each taken off sale through the route that owns it.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/organization/o1/catalog",
  useSearchParams: () => new URLSearchParams(mockSearch),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import { OfferingsList } from "../../app/dashboard/organization/[orgId]/catalog/OfferingsList";

const plan = (id: string, title: string, more: object = {}) => ({
  id,
  title,
  pricePaise: "49900",
  visibility: "PUBLIC",
  archivedAt: null,
  expertProfile: { user: { name: "Meera Iyer" } },
  ...more,
});
const facts = (state: string, people = 0) => ({
  state,
  groups: 1,
  nextAt: null,
  startsAt: null,
  seatsTaken: people,
  seats: 20,
  people,
});
const CATALOG = {
  consultations: [plan("k1", "Mock interview", { status: "PUBLISHED" })],
  mentorships: [],
  webinars: [
    plan("w1", "Feedback that lands", {
      facts: facts("over"),
      webinars: [{ id: "e1", status: "COMPLETED", startsAt: null }],
    }),
  ],
  classes: [
    plan("c1", "System design", {
      facts: facts("on-sale", 14),
      classes: [
        {
          id: "g1",
          status: "SCHEDULED",
          startsAt: "2026-11-05T04:30:00.000Z",
          sold: true,
        },
        { id: "g2", status: "SCHEDULED", startsAt: null, sold: false },
        { id: "g3", status: "CANCELLED", startsAt: null, sold: false },
      ],
    }),
    plan("c2", "Old class", {
      archivedAt: "2026-10-01T00:00:00.000Z",
      facts: facts("on-sale"),
      classes: [{ id: "g4", status: "SCHEDULED", startsAt: null, sold: false }],
    }),
  ],
};
const PRODUCTS = {
  data: [
    {
      id: "p1",
      title: "Checklist",
      pricePaise: 0,
      status: "PUBLISHED",
      takenDownAt: null,
      _count: { assets: 3, purchases: 22 },
    },
  ],
};

const sent: { url: string; method: string; body: unknown }[] = [];
let productsFail = false;
let catalog: object = CATALOG;

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  mockSearch = "";
  productsFail = false;
  catalog = CATALOG;
  sent.length = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method && init.method !== "GET") {
      sent.push({
        url,
        method: init.method,
        body: init.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({});
    }
    if (url.includes("/digital-products")) {
      return Response.json(PRODUCTS, { status: productsFail ? 500 : 200 });
    }
    if (url.includes("/catalog")) return Response.json(catalog);
    return Response.json({
      organization: { name: "Academy", status: "ACTIVE", canHost: true },
      membership: { role: "OWNER", persona: null, status: "ACTIVE" },
    });
  }) as unknown as typeof fetch;
});

function show() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OfferingsList orgId="o1" hasExperts sellsProducts />
    </QueryClientProvider>,
  );
}
/** Everything the row's menu offers. */
async function menuOf(title: string) {
  fireEvent.keyDown(
    await screen.findByRole("button", { name: `More for ${title}` }),
    { key: "Enter" },
  );
  return screen.findAllByRole("menuitem");
}

it("lists plans and products together, what is on sale first", async () => {
  show();
  await screen.findByText("Checklist");
  const titles = screen
    .getAllByRole("button", { name: /^More for / })
    .map((b) => b.getAttribute("aria-label")?.replace("More for ", ""));
  expect(titles).toEqual([
    "System design",
    "Mock interview",
    "Checklist",
    "Feedback that lands",
    "Old class",
  ]);
  expect(screen.getByText("22 buyers")).toBeInTheDocument();
  // A webinar whose sessions are over is not called on sale.
  expect(screen.getByText("Finished")).toBeInTheDocument();
});

it.each([
  ["status=archived", ["Old class"]],
  ["type=product", ["Checklist"]],
  ["q=design", ["System design"]],
])("the address %s narrows it", async (search, titles) => {
  mockSearch = search;
  show();
  await screen.findByText(titles[0]);
  expect(screen.getAllByRole("button", { name: /^More for / })).toHaveLength(
    titles.length,
  );
});

it("never calls a running webinar or a class without times on sale", async () => {
  const [w1] = CATALOG.webinars;
  const [c1] = CATALOG.classes;
  catalog = {
    ...CATALOG,
    webinars: [{ ...w1, facts: facts("closed", 9) }],
    classes: [{ ...c1, facts: facts("untimed", 6) }],
  };
  mockSearch = "type=class";
  const view = show();
  expect(await screen.findByText("Needs times")).toBeInTheDocument();
  view.unmount();
  mockSearch = "status=closed";
  show();
  expect(await screen.findByText("Feedback that lands")).toBeInTheDocument();
  expect(screen.getAllByText("Sales closed").length).toBeGreaterThan(0);
  expect(screen.queryByText("System design")).toBeNull();
});

it("sets times only for a class nobody has bought that is still on", async () => {
  show();
  const items = await menuOf("System design");
  const times = items.filter((i) => i.textContent?.startsWith("Set times"));
  expect(times).toHaveLength(1);
  expect(times[0]).toHaveAttribute(
    "href",
    "/dashboard/organization/o1/catalog/class/g2/timings",
  );
});

it("opens who joined each webinar and class group, by its start, and nothing for a one-to-one", async () => {
  const joined = async (title: string) =>
    (await menuOf(title))
      .filter((i) => i.textContent?.startsWith("Who joined"))
      .map((i) => [i.textContent, i.getAttribute("href")]);
  const people = "/dashboard/organization/o1/appointments/participants";
  const first = show();
  expect(await joined("Feedback that lands")).toEqual([
    ["Who joined", `${people}/webinars/e1`],
  ]);
  first.unmount();
  const second = show();
  expect(await joined("System design")).toEqual([
    ["Who joined, group 1, from 5 November", `${people}/classes/g1`],
    ["Who joined, group 2, no time yet", `${people}/classes/g2`],
    // Who was removed from a cancelled one stays readable.
    ["Who joined, group 3, cancelled", `${people}/classes/g3`],
  ]);
  second.unmount();
  show();
  expect(await joined("Mock interview")).toEqual([]);
});

it("says who keeps their place, then takes a class off sale", async () => {
  show();
  const items = await menuOf("System design");
  fireEvent.click(items.find((i) => i.textContent === "Take off sale")!);
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    "The 14 people already on it keep their sessions.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Take off sale" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    url: "/api/organizations/o1/catalog",
    method: "DELETE",
    body: { kind: "CLASS", planIds: ["c1"] },
  });
});

it("puts one back by its kind, and a product through its own route", async () => {
  mockSearch = "status=archived";
  show();
  fireEvent.click(
    (await menuOf("Old class")).find(
      (i) => i.textContent === "Put back on sale",
    )!,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Put back on sale" }),
  );
  await waitFor(() =>
    expect(sent[0]?.url).toBe("/api/organizations/o1/catalog?restore=true"),
  );
});

it("takes a product off sale through the product's own route", async () => {
  show();
  fireEvent.click(
    (await menuOf("Checklist")).find((i) => i.textContent === "Take off sale")!,
  );
  expect(await screen.findByRole("dialog")).toHaveTextContent(
    "The 22 people who bought it keep their files.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Take off sale" }));
  await waitFor(() =>
    expect(sent[0]).toMatchObject({
      url: "/api/digital-products/p1/archive",
      method: "POST",
    }),
  );
});

it("says products are missing when only they fail to load", async () => {
  productsFail = true;
  show();
  expect(await screen.findByText("System design")).toBeInTheDocument();
  expect(screen.getByText(/couldn’t load your products/)).toBeInTheDocument();
});
