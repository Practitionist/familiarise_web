/**
 * The organisation close dialog says, before the request, that an organisation
 * owning a digital product is deactivated rather than deleted, and after it
 * tells the manager which of the two happened, from the route's answer.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { CloseOrganization } from "@/app/dashboard/organization/[orgId]/settings/OwnersPanel";

function closeWith(reply: { status: number; body?: unknown }) {
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      return {
        ok: reply.status < 400,
        status: reply.status,
        json: async () => reply.body ?? {},
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CloseOrganization orgId="org_1" name="Acme Learning" slug="acme" />
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Close it: Acme Learning" }),
  );
}

function confirm() {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "acme" } });
  fireEvent.click(screen.getByRole("button", { name: "Close it" }));
}

async function closed() {
  confirm();
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard"));
}

beforeEach(() => {
  // The dialogs are sheets on a phone; jsdom has no media queries.
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
  mockPush.mockReset();
  mockToast.mockReset();
});

it("warns that a product owner is closed and kept, then says it was closed", async () => {
  closeWith({ status: 200, body: { softDeleted: true } });
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain(
    "If there are invoices, payments or products, even a draft one, we close it and keep those records.",
  );
  await closed();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Acme Learning is closed",
      description: expect.stringContaining("records are kept"),
    }),
  );
});

it("says the organisation was deleted when the route hard-deletes it", async () => {
  closeWith({ status: 204 });
  await screen.findByRole("dialog");
  await closed();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Acme Learning is deleted" }),
  );
});

it("lists what is still open, with a link to each, and stays on the page", async () => {
  closeWith({
    status: 409,
    body: {
      error: "Wind-down required before deletion: …",
      code: "ORG_WIND_DOWN_REQUIRED",
      counts: { contracts: 2, walletBalance: 1, licenceDays: 1 },
    },
  });
  await screen.findByRole("dialog");
  confirm();
  await screen.findByText("You can’t close Acme Learning yet");
  const open = screen.getByRole("dialog");
  expect(open.textContent).toContain("2 contracts are open");
  expect(open.textContent).not.toContain("Wind-down");
  expect(open.textContent).toContain("Some licence days aren’t billed yet");
  expect(screen.getByRole("link", { name: "Wallet" })).toHaveAttribute(
    "href",
    "/dashboard/organization/org_1/billing?tab=wallet",
  );
  expect(mockPush).not.toHaveBeenCalled();
});
