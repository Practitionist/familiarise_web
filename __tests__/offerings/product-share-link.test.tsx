/**
 * An expert's product list offers "Share link" on a live product: it copies the
 * product page with the expert's signed `?via=` token, the link the middleware
 * remembers and the purchase prices at the own-link rate. A draft offers none.
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = jest.fn();
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", consultantProfileId: "cp_owner" } },
    isPending: false,
  }),
}));

import { DigitalProductList } from "@/components/offerings/list/DigitalProductList";
import { parseViaToken } from "@/lib/referrals/attribution-token-shape";

const TOKEN = `cp_owner.1764900000.${"A".repeat(43)}`;
const row = (id: string, status: string) => ({
  id,
  title: `Guide ${id}`,
  slug: `guide-${id}`,
  category: "DOCUMENT",
  pricePaise: 50_000,
  status,
  takenDownAt: null,
  _count: { assets: 1, purchases: 0 },
});

const writeText = jest.fn(async (_text: string) => undefined);

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText } });
  global.fetch = jest.fn(async (url: RequestInfo | URL) => {
    const body = String(url).includes("/api/referrals/expert-link")
      ? {
          consultantProfileId: "cp_owner",
          href: `/explore/experts/cp_owner?via=${TOKEN}`,
        }
      : { data: [row("live", "PUBLISHED"), row("draft", "DRAFT")] };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as typeof fetch;
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it("copies a live product's page with the expert's own-link token, and offers no link on a draft", async () => {
  render(<DigitalProductList consultantId="cp_owner" />, { wrapper });
  await screen.findByText("Guide live");
  expect(screen.getAllByText("Share link")).toHaveLength(1);

  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith("/api/referrals/expert-link"),
  );
  await waitFor(async () => {
    fireEvent.click(screen.getByText("Share link"));
    expect(writeText).toHaveBeenLastCalledWith(
      `${window.location.origin}/explore/products/guide-live?via=${TOKEN}`,
    );
  });
  const copied = new URL(writeText.mock.calls.at(-1)?.[0] ?? "");
  expect(copied.pathname).toBe("/explore/products/guide-live");
  expect(parseViaToken(copied.searchParams.get("via"))).toBe(TOKEN);
});
