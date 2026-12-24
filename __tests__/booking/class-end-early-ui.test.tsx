/** "End class early": the host reads what goes back before agreeing, and the end is bound to that figure. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mock = vi.hoisted(() => ({
  preview: {} as Record<string, unknown>,
  readFails: false,
  endFails: false,
  fetch: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../../lib/auth/identity-header", () => ({
  fetchWithIdentity: async (url: string, init?: RequestInit) => {
    mock.fetch(url, init);
    const isPost = init?.method === "POST";
    return {
      ok: isPost ? !mock.endFails : !mock.readFails,
      json: async () =>
        isPost ? { error: "What goes back is now ₹900.00." } : mock.preview,
    };
  },
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mock.toast }),
}));

import {
  ClassEndedEarly,
  EndClassEarly,
} from "../../components/appointments/detail/EndClassEarly";

const PREVIEW = {
  held: 3,
  sold: 8,
  refusal: null,
  refundPaise: 500_000,
  seats: 2,
  supportSeats: 1,
  hasExtras: true,
  strike: true,
};
const open = () => {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <EndClassEarly appointmentId="apt-1" expertProfileId="profile-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "End class early" }));
};
const confirm = () =>
  screen.getByRole("button", { name: "End the class" }) as HTMLButtonElement;
const posted = () =>
  mock.fetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([url, init]) => [url, JSON.parse(init.body)]);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mock, { preview: PREVIEW, readFails: false, endFails: false });
});

describe("ending a class early", () => {
  it("offers no end until it says what goes back, to how many, and what it costs the host", async () => {
    open();
    expect(confirm().disabled).toBe(true);
    await screen.findByText(/3 of 8 sessions ran/);
    const text = screen.getByRole("dialog").textContent;
    expect(text).toMatch(/₹5,000\.00 goes back to 2 learners/);
    expect(text).toMatch(/Our team works out the refund of 1 learner/);
    expect(text).toMatch(/so are its extra sessions/);
    expect(text).toMatch(/counts once against your reliability/);
    expect(posted()).toEqual([]);
    fireEvent.click(confirm());
    await waitFor(() =>
      expect(posted()).toEqual([
        ["/api/appointments/apt-1/end-early", { expectedRefundPaise: 500_000 }],
      ]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says why it can't end now, with nothing to confirm", async () => {
    mock.preview = {
      ...PREVIEW,
      refusal: "We're still confirming what happened.",
      refundPaise: null,
    };
    open();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(confirm().disabled).toBe(true);
  });

  it("offers a retry when the figure can't be read", async () => {
    mock.readFails = true;
    open();
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeTruthy();
    expect(confirm().disabled).toBe(true);
  });

  it("reads the figure again and stays open when the end is refused", async () => {
    open();
    await screen.findByText(/3 of 8 sessions ran/);
    mock.endFails = true;
    mock.preview = { ...PREVIEW, refundPaise: 90_000 };
    fireEvent.click(confirm());
    expect(await screen.findByText(/₹900\.00 goes back/)).toBeTruthy();
  });

  it("says nothing of reliability to an operator, whose end strikes nobody", async () => {
    mock.preview = { ...PREVIEW, strike: false };
    open();
    await screen.findByText(/3 of 8 sessions ran/);
    expect(screen.getByRole("dialog").textContent).not.toMatch(/reliability/);
  });
});

it("tells a learner of a class that ran short how many sessions ran, and money only when they paid", () => {
  const text = (props: React.ComponentProps<typeof ClassEndedEarly>) =>
    render(<ClassEndedEarly {...props} />).container.textContent;
  expect(text({ held: 3, sold: 8, paid: true })).toMatch(
    /3 of 8 sessions ran\. What you paid/,
  );
  expect(text({ held: 3, sold: 8, paid: false })).toMatch(/ran\.$/);
  expect(text({ held: 8, sold: 8, paid: true })).toBe("");
});
