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

import { DangerZoneCard } from "@/app/dashboard/organization/[orgId]/settings/GeneralPanel";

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
      <DangerZoneCard
        orgId="org_1"
        orgName="Acme Learning"
        orgSlug="acme"
        orgStatus="ACTIVE"
        canDeleteOrg
      />
    </QueryClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Deactivate organization" }),
  );
}

async function confirm() {
  fireEvent.change(screen.getByLabelText(/Type the organization slug/), {
    target: { value: "acme" },
  });
  const buttons = screen.getAllByRole("button", {
    name: "Deactivate organization",
  });
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/dashboard"));
}

beforeEach(() => {
  // The leave dialog is a responsive modal; jsdom has no media queries.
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

it("warns that a product owner is deactivated, then says it was deactivated", async () => {
  closeWith({ status: 200, body: { softDeleted: true } });
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog.textContent).toContain(
    "An organization that owns any digital product, even a draft, is deactivated rather than deleted.",
  );
  await confirm();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "Organization deactivated",
      description: expect.stringContaining("Acme Learning is closed"),
    }),
  );
});

it("says the organisation was deleted when the route hard-deletes it", async () => {
  closeWith({ status: 204 });
  await screen.findByRole("alertdialog");
  await confirm();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Organization deleted" }),
  );
});
