/**
 * @vitest-environment jsdom
 */
/** The roster's two readers: the host organisation's page and the expert's, and what each one's controls send. */
import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  ConductRemovalBodySchema,
  ManagerRemovalReasonSchema,
} from "@/schemas/conduct-removal";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import {
  EventRoster,
  type EventRosterProps,
} from "@/components/events/EventRoster";

const PEOPLE = {
  webinarEvent: {
    id: "w1",
    maxParticipants: 20,
    webinarPlan: {
      title: "Reading a balance sheet",
      pricePaise: 50_000,
      maxParticipants: 20,
    },
  },
  participants: [
    {
      id: "u-asha",
      name: "Asha",
      email: "a***@school.example",
      participantStatus: "CONFIRMED",
      seatTrail: [],
    },
  ],
  removedAttendees: [
    {
      id: "u-ravi",
      name: "Ravi",
      email: "r***@school.example",
      removal: "CONDUCT",
      underReview: true,
    },
    {
      id: "u-meera",
      name: "Meera",
      email: "m***@school.example",
      removal: "ORGANISER",
      underReview: false,
    },
  ],
  refundPlaces: [{ userId: "u-asha", returnedTo: "ORGANISATION" }],
  seatPayments: undefined as object[] | undefined,
};

let answer: () => Response;
const sent: { url: string; method: string; body: unknown }[] = [];

beforeEach(() => {
  toast.mockReset();
  sent.length = 0;
  answer = () => Response.json(PEOPLE);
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
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (!init?.method) return answer();
    sent.push({
      url: String(input),
      method: init.method,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json({
      removed: true,
      caseReference: "SR-1",
      earningsHeld: true,
      refund: { amountRefundedPaise: 50_000, refundPct: 100, rail: "INTERNAL" },
    });
  }) as unknown as typeof fetch;
});

const MANAGER = { canRemove: true, viewerUserId: "u-manager" };
const show = (organisation?: EventRosterProps["organisation"]) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <EventRoster
        kind="webinar"
        eventId="w1"
        back={{ href: "/back", label: "Offerings" }}
        organisation={organisation}
      />
    </QueryClientProvider>,
  );
/** The table and its phone cards both hold each control; either one works. */
const openRemoval = async () =>
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "Remove Asha" }))[0],
  );

it("shows a manager who joined and where a refund goes, never a price or a way to let someone back", async () => {
  show(MANAGER);
  expect(
    await screen.findByRole("heading", {
      name: "Who joined Reading a balance sheet",
    }),
  ).toBeInTheDocument();
  expect(screen.getByText("1 of 20 places taken")).toBeInTheDocument();
  expect(screen.getAllByText("a***@school.example").length).toBeGreaterThan(0);
  expect(screen.getAllByText("the organisation that paid")).toHaveLength(2);
  expect(screen.queryByText("Payment")).toBeNull();
  expect(document.body.textContent).not.toContain("₹");
  expect(screen.getAllByText("Removal under review")).toHaveLength(2);
  expect(screen.getAllByText("Support can let them back in")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /back$/ })).toBeNull();
});

it("a manager's removal with a refund waits for a reason, sends what the route reads, and says what was refunded", async () => {
  show(MANAGER);
  await openRemoval();
  const submit = screen.getByRole("button", { name: "Remove and refund" });
  expect(submit).toBeDisabled();
  expect(screen.getByRole("dialog")).toHaveTextContent(
    "Any refund goes to the organisation that paid.",
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "  Joined twice " },
  });
  fireEvent.click(submit);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    url: "/api/participants/webinar/w1?userId=u-asha",
    method: "DELETE",
  });
  expect(ManagerRemovalReasonSchema.parse(sent[0].body)).toEqual({
    reason: "Joined twice",
  });
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      title: "Participant removed",
      description:
        "₹500.00 (100% of the seat) went back to the sponsoring organisation's balance; nothing was charged to them.",
    }),
  );
});

it("a manager's removal for conduct goes through the conduct door with its reason", async () => {
  show(MANAGER);
  await openRemoval();
  fireEvent.click(screen.getByRole("radio", { name: /Remove for conduct/ }));
  const native = document.querySelector("select");
  if (!native) throw new Error("no native select rendered");
  fireEvent.change(native, { target: { value: "DISRUPTIVE" } });
  const submit = screen.getByRole("button", { name: "Remove" });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    url: "/api/participants/webinar/w1/remove",
    method: "POST",
  });
  expect(ConductRemovalBodySchema.parse(sent[0].body)).toMatchObject({
    targetUserId: "u-asha",
    reason: "DISRUPTIVE",
  });
});

it("a role that only reads gets no control and no refund column", async () => {
  show({ ...MANAGER, canRemove: false });
  await screen.findAllByText("Asha");
  expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  expect(screen.queryByText("Refund goes to")).toBeNull();
});

it("a manager who joined leaves from their own booking, not from here", async () => {
  show({ ...MANAGER, viewerUserId: "u-asha" });
  expect(await screen.findAllByText("You")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
});

it("says so when nobody has joined, and when the list could not load", async () => {
  answer = () =>
    Response.json({ ...PEOPLE, participants: [], removedAttendees: [] });
  const empty = show(MANAGER);
  expect(await screen.findByText("Nobody has joined yet")).toBeInTheDocument();
  empty.unmount();

  answer = () => new Response("Internal error", { status: 500 });
  show(MANAGER);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "We couldn’t load this list",
  );
  answer = () => Response.json(PEOPLE);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await screen.findAllByText("Asha")).length).toBeGreaterThan(0);
});

it("the expert's page keeps what each seat paid, removes without a reason, and lets a person back", async () => {
  answer = () =>
    Response.json({
      ...PEOPLE,
      seatPayments: [
        {
          userId: "u-asha",
          paymentStatus: "SUCCEEDED",
          amountPaise: "50000",
          currency: "INR",
          priceFree: false,
        },
      ],
    });
  show();
  expect((await screen.findAllByText("₹500.00")).length).toBeGreaterThan(0);
  expect(screen.queryByText("Refund goes to")).toBeNull();
  expect(
    screen.getAllByRole("button", { name: "Allow Meera back" }).length,
  ).toBeGreaterThan(0);
  await openRemoval();
  fireEvent.click(screen.getByRole("button", { name: "Remove and refund" }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0].body).toBeUndefined();
});

it.each([
  [
    "the expert",
    undefined,
    {
      seatPayments: [
        {
          userId: "u-asha",
          paymentStatus: "SUCCEEDED",
          amountPaise: "0",
          currency: "INR",
          priceFree: true,
        },
      ],
    },
    "Their seat was free, so there is nothing to refund.",
  ],
  [
    "a manager",
    MANAGER,
    { refundPlaces: [{ userId: "u-asha", returnedTo: null }] },
    "There is nothing to refund on this seat.",
  ],
])(
  "removing a free seat speaks of no refund and no earnings: %s",
  async (_who, organisation, seat, sentence) => {
    answer = () => Response.json({ ...PEOPLE, ...seat });
    show(organisation);
    await openRemoval();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(sentence);
    const money = () =>
      (dialog.textContent ?? "")
        .replace(sentence, "")
        .match(/refund|earnings|paid|₹/gi);
    expect(money()).toBeNull();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: /Remove for conduct/ }));
    expect(dialog).toHaveTextContent("decides within 72 hours");
    expect(money()).toBeNull();
  },
);
