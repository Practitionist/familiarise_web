/**
 * Before they confirm, a buyer reads that they are already busy at that time,
 * with their own booking's time in their zone. The notice never blocks: with no
 * answer, or nobody signed in, the page is as it was.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const viewer = vi.hoisted(() => ({
  session: null as { user: { id: string; timezone: string } } | null,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: viewer.session }),
}));

import { BuyerBusyNotice } from "@/app/checkout/plans/components/BuyerBusyNotice";
import { useClassCheckout } from "@/app/checkout/plans/adapters/use-class-checkout";
import { useWebinarCheckout } from "@/app/checkout/plans/adapters/use-webinar-checkout";

const WEBINAR = "2099-03-14T06:30:00.000Z";
const at = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const clash = (startsAt = WEBINAR, id = "apt-9", isSeat = false) => ({
  startsAt,
  endsAt: at(startsAt, 60),
  own: {
    appointmentId: id,
    startsAt: at(startsAt, 30),
    endsAt: at(startsAt, 90),
    isSeat,
  },
});
const TOKYO = "Asia/Tokyo";

describe("the notice", () => {
  it("names the buyer's own time in their zone, links to it, and offers another time", () => {
    render(
      <BuyerBusyNotice
        clashes={[clash()]}
        zone={TOKYO}
        another={{ label: "Choose another time", href: "/pick" }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      /You already have a session booked during this time: Sat 14 Mar, 4:00\s*–\s*5:00 PM/,
    );
    expect(
      screen.getByRole("link", { name: "Open that booking" }),
    ).toHaveAttribute("href", "/dashboard/go/auto/appointments/apt-9");
    expect(
      screen.getByRole("link", { name: "Choose another time" }),
    ).toHaveAttribute("href", "/pick");
  });

  it("lists each clashing session of a class, and only those", () => {
    render(
      <BuyerBusyNotice
        clashes={[clash(), clash("2099-03-21T06:30:00.000Z", "apt-10")]}
        zone={TOKYO}
        many
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "You already have a session booked during 2 of these sessions",
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("is absent with no clash", () => {
    const { container } = render(<BuyerBusyNotice clashes={[]} zone={TOKYO} />);
    expect(container).toBeEmptyDOMElement();
  });
});

const occurrence = (n: number, startsAt: string) => ({
  id: `s${n}`,
  ordinal: n,
  startsAt,
  endsAt: at(startsAt, 60),
  completionStatus: "SCHEDULED",
  deletedAt: null,
  hostCancelledAt: null,
  voidedAt: null,
  seatsSettledAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
});
const plan = {
  id: "plan-1",
  title: "Pottery",
  pricePaise: 100_000,
  maxParticipants: 10,
  expertProfile: { id: "ep-1", headline: "Potter", user: { name: "Asha" } },
};
const batch = (id: string, startsAt: string) => ({
  id,
  status: "SCHEDULED",
  deletedAt: null,
  maxParticipants: 10,
  appointment: {
    _count: { participants: 0 },
    occurrences: [occurrence(1, startsAt)],
  },
});
const PLANS: Record<string, object> = {
  "/api/plans/webinars/plan-1": {
    ...plan,
    webinars: [batch("w-1", WEBINAR), batch("w-2", "2099-04-01T06:30:00.000Z")],
  },
  "/api/plans/classes/plan-1": {
    ...plan,
    totalSessions: 1,
    sessionsPerWeek: 1,
    durationInMonths: 1,
    classes: [batch("c-1", WEBINAR)],
  },
};
let answer: () => Promise<Response>;
const asked = vi.fn();
beforeEach(() => {
  viewer.session = { user: { id: "u-1", timezone: TOKYO } };
  asked.mockReset();
  answer = async () => Response.json({ clashes: [clash()] });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/checkout/buyer-clashes")) {
      asked(JSON.parse(String(init?.body)));
      return answer();
    }
    return Response.json({ data: PLANS[String(url)] });
  });
});

type Adapter = ReturnType<typeof useWebinarCheckout>;
/** A live page: the hook's details on screen, and the hook's latest answer. */
async function open(useAdapter: () => Adapter) {
  const result = { current: null as unknown as Adapter };
  function Page() {
    result.current = useAdapter();
    return <>{result.current.detailRows}</>;
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Page />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  return result;
}
const BUSY = /You already have a session/;

describe("the checkout pages", () => {
  it("a webinar shows it beside its time, with the other date on sale", async () => {
    const result = await open(() =>
      useWebinarCheckout("plan-1", { eventId: "w-1" }),
    );
    await screen.findByText(BUSY);
    expect(asked).toHaveBeenCalledWith(
      expect.objectContaining({ appointmentType: "WEBINAR", eventId: "w-1" }),
    );
    expect(
      screen.getByRole("link", { name: "See other dates" }),
    ).toHaveAttribute("href", "/explore/programs/plans/webinars/plan-1");
    // It says so; it does not stop the sale.
    expect(result.current.error).toBeNull();
  });

  it("a class with one batch shows it with no other batch to offer", async () => {
    await open(() => useClassCheckout("plan-1", { eventId: "c-1" }));
    await screen.findByText(BUSY);
    expect(screen.queryByRole("link", { name: /See other/ })).toBeNull();
  });

  it("reads again after a refusal, so a booking made meanwhile shows here too", async () => {
    answer = async () => Response.json({ clashes: [] });
    const result = await open(() =>
      useWebinarCheckout("plan-1", { eventId: "w-1" }),
    );
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(BUSY)).toBeNull();
    answer = async () => Response.json({ clashes: [clash()] });
    act(() => {
      expect(result.current.onCheckoutRefusal?.({ error: "Busy" })).toBe(false);
    });
    await screen.findByText(BUSY);
  });

  it.each([
    ["the read fails", () => new Response("no", { status: 500 }), true],
    ["nobody is signed in", () => Response.json({ clashes: [clash()] }), false],
  ])(
    "shows nothing and blocks nothing when %s",
    async (_l, reply, signedIn) => {
      if (!signedIn) viewer.session = null;
      answer = async () => reply();
      const result = await open(() =>
        useWebinarCheckout("plan-1", { eventId: "w-1" }),
      );
      if (signedIn) await waitFor(() => expect(asked).toHaveBeenCalled());
      else expect(asked).not.toHaveBeenCalled();
      expect(screen.queryByText(BUSY)).toBeNull();
      expect(result.current.error).toBeNull();
    },
  );
});
