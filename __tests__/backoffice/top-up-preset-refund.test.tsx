/**
 * A held top-up's row opens the refund dialog with its preset, and the refund it
 * sends names the top-up it pays, so the writer records the attribution.
 */
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { TOP_UP_PRESET_BODY } from "../fixtures/top-up-preset";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/admin/money/refunds",
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockCallOpsDoor = vi.hoisted(() =>
  vi.fn(async function (_url: string, _body: Record<string, unknown>) {
    return {};
  }),
);
vi.mock("../../components/dashboard/backoffice/money/ops-door", () => ({
  callOpsDoor: (url: string, body: Record<string, unknown>) =>
    mockCallOpsDoor(url, body),
}));

import { RefundsPage } from "../../components/dashboard/shared/RefundsPage";

// jsdom has neither; the dialog reads a media query and its checkbox measures itself.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

it("the held top-up's Issue refund sends its preset and names the top-up it pays", async () => {
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    if (String(url).includes("/needs-human")) {
      return {
        ok: true,
        json: async () => ({
          items: [
            {
              id: `owed-held:${TOP_UP_PRESET_BODY.paysTopUp}`,
              message: "Payment pay_1 (occ:3): refund the top-up by hand.",
              createdAt: "2026-12-01T10:00:00.000Z",
              paymentId: TOP_UP_PRESET_BODY.paymentId,
              occurrenceId: null,
              unitPaise: null,
              amountPaise: TOP_UP_PRESET_BODY.amountPaise,
              holdRef: TOP_UP_PRESET_BODY.paysTopUp,
              releasable: false,
              kind: "owed-already-held",
              caseId: null,
            },
          ],
        }),
      } as Response;
    }
    return { ok: false, json: async () => ({}) } as Response;
  }) as typeof fetch;
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
  await screen.findAllByText(/refund the top-up by hand/);
  // The row's own Issue refund, not the page header's.
  fireEvent.click(
    within(screen.getByRole("table")).getByRole("button", {
      name: "Issue refund",
    }),
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "the held session's top-up" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Refund" }));

  await waitFor(() => expect(mockCallOpsDoor).toHaveBeenCalledTimes(1));
  const [url, body] = mockCallOpsDoor.mock.calls[0];
  expect(url).toBe("/api/admin/refunds/issue");
  expect(body).toMatchObject(TOP_UP_PRESET_BODY);
});
