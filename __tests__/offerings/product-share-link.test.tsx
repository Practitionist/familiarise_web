/**
 * An expert's product list offers "Share link" on a live product. It copies only
 * the product page carrying the expert's signed `?via=` token, the link the
 * middleware remembers and the purchase prices at the own-link rate: while the
 * token loads the control is disabled, after a failed request it offers Retry and
 * copies nothing, and a refused clipboard shows the same signed URL to copy by hand.
 */
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "owner_1", expertProfileId: "cp_owner" } },
    isPending: false,
  }),
}));

import { DigitalProductList } from "@/components/offerings/list/DigitalProductList";
import { parseViaToken } from "@/lib/referrals/attribution-token-shape";

const TOKEN = `cp_owner.1764900000.${"A".repeat(43)}`;
const SIGNED = `${window.location.origin}/explore/products/guide-live?via=${TOKEN}`;
const UNSIGNED = `${window.location.origin}/explore/products/guide-live`;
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

type Reply = { ok: boolean; body: unknown };
const signed: Reply = {
  ok: true,
  body: {
    expertProfileId: "cp_owner",
    href: `/explore/experts/cp_owner?via=${TOKEN}`,
  },
};
/** Each expert-link request takes the next queued reply. */
let linkReplies: Array<Promise<Reply>> = [];
const writeText = vi.fn(async (_text: string) => undefined);

beforeEach(() => {
  vi.clearAllMocks();
  linkReplies = [Promise.resolve(signed)];
  Object.assign(navigator, { clipboard: { writeText } });
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const reply = String(url).includes("/api/referrals/expert-link")
      ? await (linkReplies.shift() ?? Promise.resolve(signed))
      : {
          ok: true,
          body: { data: [row("live", "PUBLISHED"), row("draft", "DRAFT")] },
        };
    return {
      ok: reply.ok,
      status: reply.ok ? 200 : 500,
      json: async () => reply.body,
    } as Response;
  }) as typeof fetch;
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const renderList = async () => {
  render(<DigitalProductList consultantId="cp_owner" />, { wrapper });
  await screen.findByText("Guide live");
};

const expectSignedCopy = () => {
  const copied = new URL(writeText.mock.calls.at(-1)?.[0] ?? "");
  expect(copied.pathname).toBe("/explore/products/guide-live");
  expect(parseViaToken(copied.searchParams.get("via"))).toBe(TOKEN);
};

it("keeps Share link disabled while the token loads, then copies the signed product URL once", async () => {
  let answer!: (reply: Reply) => void;
  linkReplies = [new Promise<Reply>((resolve) => (answer = resolve))];
  await renderList();

  const preparing = screen.getByRole("button", { name: /preparing link/i });
  expect(preparing).toHaveProperty("disabled", true);
  fireEvent.click(preparing);
  expect(writeText).not.toHaveBeenCalled();
  expect(mockToast).not.toHaveBeenCalled();
  // A draft offers no link at all.
  expect(
    screen.getAllByRole("button", { name: /preparing link/i }),
  ).toHaveLength(1);

  answer(signed);
  fireEvent.click(await screen.findByRole("button", { name: "Share link" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  expect(writeText).toHaveBeenCalledWith(SIGNED);
  expectSignedCopy();
});

it("copies nothing after a failed token request and offers Retry, which then prepares the signed link", async () => {
  linkReplies = [
    Promise.resolve({ ok: false, body: {} }),
    Promise.resolve(signed),
  ];
  await renderList();

  await screen.findByText("Couldn't prepare your link");
  expect(screen.queryByRole("button", { name: "Share link" })).toBeNull();
  expect(writeText).not.toHaveBeenCalled();
  expect(mockToast).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(await screen.findByRole("button", { name: "Share link" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  expectSignedCopy();
});

it("shows the signed URL to copy by hand when the clipboard is refused, and never the unsigned one", async () => {
  writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
  await renderList();

  fireEvent.click(await screen.findByRole("button", { name: "Share link" }));
  const field = await screen.findByDisplayValue(SIGNED);
  expect(field).toHaveProperty("readOnly", true);
  expect(screen.queryByDisplayValue(UNSIGNED)).toBeNull();
  const notice = JSON.stringify(mockToast.mock.calls);
  expect(notice).not.toMatch(/View page|address bar|Link copied/);
});
