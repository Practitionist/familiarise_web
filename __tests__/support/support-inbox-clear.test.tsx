import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { SupportInboxShell } from "@/components/dashboard/backoffice/support/SupportInboxShell";

// The session-backed zone hook loads the auth client, which jsdom cannot import.
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/support",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSelectedLayoutSegment: () => null,
  useSearchParams: () => {
    const search = useSyncExternalStore(
      (notify) => {
        window.addEventListener("popstate", notify);
        return () => window.removeEventListener("popstate", notify);
      },
      () => window.location.search,
    );
    return new URLSearchParams(search);
  },
}));

vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  },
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
vi.mock("@/components/dashboard/backoffice/support/CaseList", () => ({
  CaseList: () => null,
}));
vi.mock(
  "@/components/dashboard/backoffice/support/StaffSupportComposeDialog",
  () => ({ StaffSupportComposeDialog: () => null }),
);

vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => false,
  useIsDesktop: () => true,
}));
const ARTICLES = {} as Parameters<typeof SupportInboxShell>[0]["articles"];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it("Clear cancels an unsubmitted search and preserves the selected view", () => {
  window.history.replaceState(
    null,
    "",
    "/dashboard/admin/support?view=sla-at-risk&status=OPEN&page=3",
  );
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SupportInboxShell articles={ARTICLES} helpArticles={[]} />
    </QueryClientProvider>,
  );

  fireEvent.change(screen.getByRole("searchbox", { name: "Search cases" }), {
    target: { value: "invoice" },
  });
  act(() => vi.advanceTimersByTime(100));
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  act(() => vi.advanceTimersByTime(500));

  expect(screen.getByRole("searchbox", { name: "Search cases" })).toHaveValue(
    "",
  );
  expect(window.location.search).toBe("?view=sla-at-risk");
  expect(
    screen.queryByRole("button", { name: "Clear" }),
  ).not.toBeInTheDocument();
  client.clear();
});
