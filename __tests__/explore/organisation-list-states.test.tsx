/**
 * The organisation list never shows an empty directory, filters that match
 * nothing and a failed read as each other, and grows its tools with the list.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OrganisationsList } from "@/app/explore/enterprise/organisations/OrganisationsList";
import type {
  OrganisationListItem,
  OrganisationsResponse,
} from "@/lib/explore/organisation-types";

const address = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => address.params,
}));

const item = (i: number): OrganisationListItem => ({
  id: `o${i}`,
  name: `Org ${i}`,
  slug: `org-${i}`,
  logo: null,
  description: null,
  directoryType: null,
  peopleCount: 0,
  people: [],
  offers: [{ kind: "class", count: 1 }],
  callFromPaise: null,
});

function response(total: number, page = 1): OrganisationsResponse {
  const data = Array.from({ length: total }, (_, i) => item(i)).slice(
    (page - 1) * 8,
    page * 8,
  );
  return {
    data,
    meta: {
      total,
      page,
      limit: 8,
      totalPages: Math.max(1, Math.ceil(total / 8)),
      directoryTotal: total,
      types: [],
    },
  };
}

const fetchMock = vi.fn();
const answer = (body: unknown, ok = true) => ({ ok, json: async () => body });

function renderList(initial: OrganisationsResponse) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <OrganisationsList initial={initial} />
    </QueryClientProvider>,
  );
}

const heading = (name: string | RegExp) =>
  screen.queryByRole("heading", { name });

beforeEach(() => {
  address.params = new URLSearchParams();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("organisation list states", () => {
  it("says Opening soon when nothing is listed", () => {
    renderList(response(0));
    expect(heading("Opening soon")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Find an expert" }),
    ).toHaveAttribute("href", "/explore/experts");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("offers to clear filters that match nothing", async () => {
    address.params = new URLSearchParams("search=robotics");
    const none = response(4);
    fetchMock.mockResolvedValue(
      answer({ data: [], meta: { ...none.meta, total: 0 } }),
    );
    renderList(response(4));
    expect(
      await screen.findByRole("heading", {
        name: "No organisation matches “robotics”",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Clear filters" }),
    ).toBeInTheDocument();
    expect(heading("Opening soon")).toBeNull();
  });

  it("says a failed read failed, and tries again", async () => {
    address.params = new URLSearchParams("book=class");
    fetchMock.mockResolvedValue(answer({}, false));
    renderList(response(4));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("We couldn’t load");
    expect(heading(/No organisation matches/)).toBeNull();
    expect(heading("Opening soon")).toBeNull();

    fetchMock.mockResolvedValue(answer(response(1)));
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("article")).toBeInTheDocument();
  });

  it("has no search box, filters or count below 12", () => {
    renderList(response(11));
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByText(/organisations$/)).toBeNull();
  });

  it("has search and sort from 12, and no type filter without two types", () => {
    renderList(response(12));
    expect(screen.getByRole("search")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Sort by" })).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Type" })).toBeNull();
  });

  it("keeps an old type address filtering, with a chip to remove it", async () => {
    address.params = new URLSearchParams("type=EXPERT_NETWORK");
    fetchMock.mockResolvedValue(answer(response(1)));
    renderList(response(4));
    expect(
      await screen.findByRole("button", { name: /Type:.*remove filter/ }),
    ).toBeInTheDocument();
    expect(String(fetchMock.mock.calls[0][0])).toContain("type=EXPERT_NETWORK");
  });

  it("loads more past 24", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      answer(
        response(
          30,
          Number(new URL(url, "http://x").searchParams.get("page") ?? 1),
        ),
      ),
    );
    renderList(response(30));
    for (const shown of [16, 24, 30]) {
      fireEvent.click(screen.getByRole("button", { name: /^Show \d+ more$/ }));
      expect(
        await screen.findByText(`You’re seeing ${shown} of 30`).catch(() =>
          // The last page removes the button and its note.
          screen.findByRole("article", { name: "Org 29" }),
        ),
      ).toBeInTheDocument();
    }
    expect(screen.getAllByRole("article")).toHaveLength(30);
  });
});
