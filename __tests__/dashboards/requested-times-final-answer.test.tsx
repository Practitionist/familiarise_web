/** The requested-times dialog never offers to set times the check says would be refused. */
import { beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/requests" }));
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));

import { RequestedSlotsDialog } from "@/components/dashboard/shared/requests/components/RequestedSlotsDialog";
import type { SlotConflictResult } from "@/utils/scheduling-engine/types";

const AT = "2031-03-04T04:30:00.000Z";
const SLOTS = [AT];
const noop = () => undefined;
const fetchMock = vi.fn();

function open(data: Partial<SlotConflictResult>) {
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        data: {
          conflicts: [],
          outsideAvailability: [],
          validSlots: [],
          ...data,
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    ),
  );
  render(
    <RequestedSlotsDialog
      open
      onOpenChange={noop}
      requestId="0193b2c4-fe9e-747c-8bf2-c90a177ef274"
      requestType="CONSULTATION"
      requestedSlots={SLOTS}
      allocateHref="/allocate"
      onConfirm={async () => undefined}
      onCancel={noop}
    />,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  window.matchMedia = (() => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

const message = "One of these times is too far ahead. Pick an earlier time.";

it("a refusal no single time explains is shown, and no time reads as free", async () => {
  open({ refusal: { message, errorCode: "VALIDATION_ERROR" } });
  expect(await screen.findByText(message)).toBeVisible();
  expect(
    screen.getByText("1 slot requested · 1 can't be booked"),
  ).toBeVisible();
  expect(screen.queryByText("Free")).toBeNull();
  expect(screen.queryByRole("button", { name: /Set these times/ })).toBeNull();
  expect(
    screen.getByRole("link", { name: "Pick another time" }),
  ).toHaveAttribute("href", `/allocate?at=${encodeURIComponent(AT)}`);
});

it("closed hours are not offered as an override when the save would still refuse", async () => {
  open({
    outsideAvailability: [{ slot: AT.slice(0, 19) }],
    refusal: { message, errorCode: "SLOT_TAKEN" },
  });
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.queryByText(/still books it/)).toBeNull();
  expect(
    screen.queryByRole("button", { name: /Set these times anyway/ }),
  ).toBeNull();
});

it.each([
  ["free", {}, "Set these times"],
  [
    "outside hours",
    { outsideAvailability: [{ slot: AT.slice(0, 19) }] },
    "Set these times anyway",
  ],
])(
  "a time that would save, %s, keeps its button",
  async (_what, data, name) => {
    open({ ...data, refusal: null });
    expect(await screen.findByRole("button", { name })).toBeEnabled();
  },
);
