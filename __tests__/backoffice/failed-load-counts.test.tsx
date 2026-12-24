/**
 * A list whose read failed shows its error state, never a count of zero it
 * did not read.
 */
import { beforeAll, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/users",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock(
  "@/components/dashboard/backoffice/support/StaffSupportComposeDialog",
  () => ({ StaffSupportComposeDialog: () => null }),
);

import { OperatorUsersPage } from "@/components/dashboard/shared/OperatorUsersPage";
import { countLabel } from "@/lib/ui/count-label";

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

it("the Users list shows its error state for a failed load, never an empty list or a pager", async () => {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: false,
    status: 500,
    json: async () => ({ error: "boom" }),
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OperatorUsersPage />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "We couldn't load this",
  );
  expect(screen.queryByText("Nobody has signed up yet")).toBeNull();
  // A pager over a read that never answered would count rows it did not read.
  expect(screen.queryByText(/0–0 of 0/)).toBeNull();
  expect(screen.queryByRole("navigation", { name: "Pagination" })).toBeNull();
});

it("countLabel prints a count only once the read answered", () => {
  const words = (n: number) => `${n} credits`;
  expect(countLabel({ loading: true, failed: false }, 0, words, "x")).toBe(
    "Loading…",
  );
  expect(
    countLabel({ loading: false, failed: true }, 0, words, "Couldn't load"),
  ).toBe("Couldn't load");
  expect(countLabel({ loading: false, failed: false }, 3, words, "x")).toBe(
    "3 credits",
  );
});
