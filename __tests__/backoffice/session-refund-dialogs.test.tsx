/**
 * The dialogs that decide a session's refund: each asks the server what its decision can refund, shows the amount,
 * and holds its confirm with the server's own sentence when only an admin may decide it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { ConfirmOutcomeDialog } from "../../components/dashboard/backoffice/money/ConfirmOutcomeDialog";
import { DoorDialog } from "../../components/dashboard/backoffice/money/DoorDialog";
import { SetOutcomeDialog } from "../../components/dashboard/backoffice/money/SetOutcomeDialog";
import { sessionDecisionQuerySchema } from "../../schemas/backoffice/door-impact";

const REFUSAL = "This can refund more than ₹5,000. An admin can decide it.";
const answer = { refundPaise: 600_000, refusal: null as string | null };
const asked: URL[] = [];
let failing = false;

beforeEach(() => {
  asked.length = 0;
  answer.refusal = null;
  failing = false;
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(new URL(url, "https://x.test"));
    return Response.json(answer, { status: failing ? 500 : 200 });
  });
});

const show = (dialog: ReactElement) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {dialog}
    </QueryClientProvider>,
  );
/** The decisions the dialog priced, read by the route's own schema. */
const priced = () =>
  asked
    .filter((url) => url.pathname === "/api/admin/sessions/occ-1/refund")
    .map(
      (url) =>
        sessionDecisionQuerySchema.parse(Object.fromEntries(url.searchParams))
          .decision,
    );
const confirmButton = (name: string) => screen.getByRole("button", { name });
const giveReason = () =>
  fireEvent.change(screen.getByPlaceholderText("Why are you doing this?"), {
    target: { value: "The expert confirmed it" },
  });
const noop = () => undefined;

const setOutcome = (
  <SetOutcomeDialog
    occurrenceId="occ-1"
    isGroupSession={false}
    initial="HELD"
    invalidate={[]}
    onClose={noop}
  />
);

describe("Set outcome", () => {
  it("prices an outcome that can refund, and no other", async () => {
    show(setOutcome);
    giveReason();
    expect(confirmButton("Set outcome")).toBeEnabled();
    expect(priced()).toEqual([]);

    fireEvent.change(screen.getByLabelText("Outcome"), {
      target: { value: "HOST_ABSENT" },
    });

    expect(await screen.findByText("₹6,000.00")).toBeInTheDocument();
    expect(priced()).toEqual(["HOST_ABSENT"]);
    expect(confirmButton("Set outcome")).toBeEnabled();
  });

  it("waits for the amount, and offers another try when it cannot be worked out", async () => {
    failing = true;
    show(setOutcome);
    giveReason();
    fireEvent.change(screen.getByLabelText("Outcome"), {
      target: { value: "HOST_ABSENT" },
    });
    expect(screen.getByText("Working out the refund…")).toBeInTheDocument();
    expect(confirmButton("Set outcome")).toBeDisabled();

    const again = await screen.findByRole("button", { name: "Try again" });
    expect(confirmButton("Set outcome")).toBeDisabled();
    failing = false;
    fireEvent.click(again);

    expect(await screen.findByText("₹6,000.00")).toBeInTheDocument();
    expect(confirmButton("Set outcome")).toBeEnabled();
  });

  it("holds the confirm and says an admin can decide it", async () => {
    answer.refusal = REFUSAL;
    show(setOutcome);
    giveReason();
    fireEvent.change(screen.getByLabelText("Outcome"), {
      target: { value: "CUT_SHORT" },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSAL);
    expect(confirmButton("Set outcome")).toBeDisabled();
  });
});

it("Confirm outcome prices the verdict it confirms", async () => {
  answer.refusal = REFUSAL;
  show(
    <ConfirmOutcomeDialog
      occurrenceId="occ-1"
      outcome="HOST_ABSENT"
      session={{
        title: "Career call",
        expert: "Asha",
        learner: "Ravi",
        startsAt: "2026-11-01T10:00:00.000Z",
        bookingType: "CONSULTATION",
        proposal: true,
      }}
      invalidate={[]}
      onClose={noop}
    />,
  );
  giveReason();
  expect(await screen.findByRole("alert")).toHaveTextContent(REFUSAL);
  expect(priced()).toEqual(["HOST_ABSENT"]);
  expect(confirmButton("Confirm outcome")).toBeDisabled();
});

describe("a class door", () => {
  const door = {
    url: "/api/admin/class-series/cls-1/cancel-session",
    title: "Cancel this session for the host",
    description: "It counts as a host miss.",
    confirm: "Cancel session",
    body: { occurrenceId: "occ-1" },
  };

  it("prices the session it cancels", async () => {
    show(
      <DoorDialog
        door={{ ...door, cancelsSession: "occ-1" }}
        invalidate={[]}
        onClose={noop}
      />,
    );
    expect(await screen.findByText("₹6,000.00")).toBeInTheDocument();
    expect(priced()).toEqual(["CANCEL_SESSION"]);
  });

  it("that cancels no session prices nothing", async () => {
    show(<DoorDialog door={door} invalidate={[]} onClose={noop} />);
    giveReason();
    await waitFor(() => expect(confirmButton("Cancel session")).toBeEnabled());
    expect(asked).toEqual([]);
  });
});
