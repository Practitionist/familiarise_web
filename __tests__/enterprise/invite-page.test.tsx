/** The invitation page asks before it joins, and shows one screen per refusal. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
  data: { user: { id: "u-1", email: "asha@example.com" } },
  isPending: false,
}));
const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ useSession: () => session }));
vi.mock("@/lib/auth/sign-out", () => ({ signOutEverywhere: signOut }));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
// Next runs pages on its own React, which has `use`; the test runner's does not.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ token: "t-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
}));

import InviteAcceptPage from "@/app/organizations/invite/[token]/page";

const PREVIEW = {
  orgName: "Nilgiri Academy",
  orgLogo: null,
  invitedAs: "Learner",
  expiresAt: "2027-01-26T06:00:00.000Z",
};
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn();
let accepted: () => Response;
let previewed: () => Response;

beforeEach(() => {
  previewed = () => answer(200, PREVIEW);
  fetchMock.mockImplementation(async (url: string) =>
    url.includes("/preview") ? previewed() : accepted(),
  );
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

const open = () =>
  act(async () => {
    render(<InviteAcceptPage params={Promise.resolve({ token: "t-1" })} />);
  });
const posts = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

describe("the invitation page", () => {
  it("joins only when Join is pressed, then waits to be opened", async () => {
    accepted = () =>
      answer(201, { organization: { id: "o-1", name: PREVIEW.orgName } });
    await open();

    await screen.findByRole("heading", { name: "Join Nilgiri Academy?" });
    expect(screen.getByText(/lasts until 26 January 2027/)).toBeVisible();
    expect(posts()).toEqual([]);

    fireEvent.click(
      screen.getByRole("button", { name: "Join Nilgiri Academy" }),
    );
    const go = await screen.findByRole("link", {
      name: "Open Nilgiri Academy",
    });
    expect(go).toHaveAttribute("href", "/dashboard/organization/o-1/home");
  });

  it("asks why a closed link is closed, and says it was cancelled", async () => {
    previewed = () => answer(410, { error: "no longer valid" });
    accepted = () => answer(409, { code: "INVITATION_CANCELLED" });
    await open();

    await screen.findByRole("heading", {
      name: "This invitation was cancelled",
    });
    expect(posts()).toHaveLength(1);
  });

  it("signs out and returns here from another address's invitation", async () => {
    accepted = () => answer(403, { code: "INVITATION_NOT_FOR_YOU" });
    await open();
    fireEvent.click(
      await screen.findByRole("button", { name: "Join Nilgiri Academy" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Use another account" }),
    );
    expect(signOut).toHaveBeenCalledWith(
      "/auth/signin?callbackUrl=%2Forganizations%2Finvite%2Ft-1",
    );
  });

  it("never joins when the preview itself failed", async () => {
    previewed = () => answer(429, { error: "slow down" });
    await open();
    await screen.findByRole("heading", {
      name: "We couldn’t reach Familiarise",
    });
    expect(posts()).toEqual([]);
  });
});
