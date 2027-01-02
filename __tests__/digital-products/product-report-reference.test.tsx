/** A product report answers with the reference the staff page shows. */
import { beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const REPORT_ID = "01890a5d-ac96-774b-bcce-b302099a8057";
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "u-1" } } }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  spamLimiter: {},
}));
vi.mock("@/lib/digital-products/creator", () => ({
  jsonError: vi.fn(),
  parseBody: async (request: Request) => ({
    ok: true,
    data: await request.json(),
  }),
}));
vi.mock("@/lib/prisma", () => ({
  default: {
    digitalProduct: { count: async () => 1 },
    digitalProductReport: { create: async () => ({ id: REPORT_ID }) },
  },
}));

import { POST } from "@/app/api/digital-products/[productId]/report/route";
import { ReportProductButton } from "@/components/digital-products/ReportProductButton";

beforeEach(() => {
  toast.mockClear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    POST(new Request(new URL(url, "https://app.test"), init), {
      params: Promise.resolve({ productId: "p-1" }),
    }),
  );
});

it("tells the reporter the reference", async () => {
  render(<ReportProductButton productId="p-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Report this product" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "The files are not what is described" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Send report" }));

  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Report RPT-099A8057 received" }),
    ),
  );
});
