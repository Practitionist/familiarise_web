import { expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "fs";
import { join } from "path";

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/hooks/useListParams", () => ({
  useListParams: () => ({
    q: "",
    page: 1,
    sort: null,
    filters: { context: null, status: null },
    setPage: vi.fn(),
    setFilters: vi.fn(),
    setFilter: vi.fn(),
  }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard/consultee/c1/support",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/hooks/useSessionFeedback", () => ({
  bookingFeedbackKey: (id: string) => ["feedback", id],
  useSessionFeedback: () => ({
    comments: {},
    ratingCauses: {},
    supportOpen: true,
  }),
}));
vi.mock("@/components/support/PlatformSupportSheet", () => ({
  PlatformSupportSheet: () => null,
}));

import { NotificationPreferencesPanel } from "@/components/notifications/NotificationPreferencesPanel";
import { SessionRatingRow } from "@/components/reviews/SessionRatingRow";
import { SupportRequestsPage } from "@/components/dashboard/shared/support/SupportRequestsPage";

it("the personal support page says support cases, not requests", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [],
      pagination: { page: 1, pageSize: 20, total: 0 },
    }),
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SupportRequestsPage basePath="/dashboard/consultee/c1" />
    </QueryClientProvider>,
  );
  expect(
    screen.getByRole("heading", { name: "Your support cases" }),
  ).toBeInTheDocument();
  expect(await screen.findByText("No support cases yet")).toBeInTheDocument();
  const button = screen.getByRole("button", { name: /New support case/ });
  fireEvent.click(button);
  expect(
    await screen.findByRole("heading", { name: "New support case" }),
  ).toBeInTheDocument();
  expect(screen.queryByText(/support request/i)).toBeNull();
});

it("the learner Library labels attended recordings Session recordings", () => {
  const src = readFileSync(
    join(process.cwd(), "components/dashboard/library/LibraryTabNav.tsx"),
    "utf8",
  );
  expect(src).toContain('recordings: "Session recordings"');
});

it("notification settings call the support toggle Support Cases", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ allNotifications: true, supportUpdates: true }),
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NotificationPreferencesPanel />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Support Cases")).toBeInTheDocument();
  expect(
    screen.getByText(/^Turns off updates on your support cases\./),
  ).toBeInTheDocument();
  expect(screen.queryByText(/ticket/i)).toBeNull();
});

it.each([
  ["app/dashboard/consultee/[consulteeId]/(features)/home/HomeTab.tsx"],
  ["app/support/_components/StillStuckCard.tsx"],
])("%s offers a support case, not a support request", (file) => {
  const src = readFileSync(join(process.cwd(), file), "utf8");
  expect(src).toContain("Open a support case");
  expect(src).not.toContain("Open a support request");
});

it("an unrated session with an open case says support case", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionRatingRow
        appointmentId="a1"
        bookingAppointmentId="b1"
        occurrenceId="o1"
        existingRating={null}
      />
    </QueryClientProvider>,
  );
  expect(
    screen.getByRole("button", {
      name: "Support case in progress · Rate anyway",
    }),
  ).toBeInTheDocument();
});
