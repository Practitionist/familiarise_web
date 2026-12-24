import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Desktop layout: the modal and the table render as dialog and table.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ role: "OWNER", canSponsor: false, canHost: true }),
  useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/members/AddPeopleDialog", () => ({
  AddPeopleDialog: () => null,
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { timezone: "UTC" } } }),
}));

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { MemberInvitationsPanel } from "@/app/dashboard/organization/[orgId]/members/MemberInvitationsPanel";
import type { InvitationRow } from "@/schemas/organizations";

const fetchMock = vi.fn();
const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});
const invitation = (
  id: string,
  emailDelivery: InvitationRow["emailDelivery"],
  overrides: Partial<InvitationRow> = {},
) => ({
  id,
  token: `tok-${id}`,
  email: `${id}@learner.test`,
  role: "MEMBER",
  persona: "LEARNER",
  status: "PENDING",
  expiresAt: "2027-01-05T00:00:00.000Z",
  createdAt: "2026-12-21T00:00:00.000Z",
  inviterId: "u-owner",
  emailDelivery,
  ...overrides,
});

// Between the fixtures' expiry dates, so a row's state never depends on the day the suite runs.
const TODAY = Date.parse("2026-12-23T00:00:00.000Z");
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(TODAY);
});
afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith("/invitations")) {
      return json({
        data: [
          invitation("sent", "sent"),
          invitation("lost", "not_sent"),
          invitation("capped", "daily_limit"),
        ],
        emailAllowance: {
          limit: 30,
          used: 30,
          freesAt: "2026-12-22T09:00:00.000Z",
        },
        sendingStop: null,
      });
    }
    if (url.endsWith("/resend")) {
      return json({
        invitation: {
          id: "lost",
          status: "PENDING",
          expiresAt: "2027-01-05T00:00:00.000Z",
        },
        delivery: "sent",
        newLink: false,
        sendingStop: null,
      });
    }
    return json({
      reissued: 2,
      newLinks: 0,
      sent: 2,
      notSent: 0,
      ownerOnly: 0,
      remaining: 0,
      sendingStop: null,
      dailyLimit: null,
    });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemberInvitationsPanel orgId="org-1" />
    </QueryClientProvider>,
  );
}

describe("MemberInvitationsPanel shows each invitation's email", () => {
  it("labels the delivery state and says when the daily limit frees up", async () => {
    renderPanel();

    // The table renders each row twice (table and card layouts).
    expect((await screen.findAllByText("Email sent")).length).toBeGreaterThan(
      0,
    );
    expect(screen.getAllByText("Not sent").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText("Not sent: daily limit reached").length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/30 of 30 invitation emails/)).toBeInTheDocument();
  });

  it("Send again posts to the invitation's resend route", async () => {
    renderPanel();
    await screen.findAllByText("Not sent");

    fireEvent.click(
      screen.getAllByRole("button", {
        name: "Send again to lost@learner.test",
      })[0],
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/organizations/org-1/invitations/lost/resend",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("offers an expired invitation again with a new link, and says after sending that the old one is dead", async () => {
    const lapsed: Partial<InvitationRow> = {
      status: "EXPIRED",
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith("/resend")
        ? json({
            invitation: {
              id: "new",
              status: "PENDING",
              expiresAt: "2027-01-05T00:00:00.000Z",
            },
            delivery: "sent",
            newLink: true,
            sendingStop: null,
          })
        : json({
            data: [
              invitation("late", "sent", lapsed),
              // Replaced already: its person holds a newer pending invitation.
              invitation("done", "sent", lapsed),
              invitation("next", "sent", { email: "done@learner.test" }),
            ],
            emailAllowance: { limit: 30, used: 3, freesAt: null },
            sendingStop: null,
          }),
    );
    renderPanel();

    const again = await screen.findAllByRole("button", {
      name: "Send again to late@learner.test",
    });
    expect(again[0]).toHaveAttribute(
      "title",
      expect.stringContaining("a new link"),
    );
    const toDone = screen.getAllByRole("button", {
      name: "Send again to done@learner.test",
    });
    expect(toDone[0]).toHaveAttribute(
      "title",
      expect.stringContaining("the same link"),
    );
    expect(toDone).toHaveLength(again.length);
    // A dead link is not offered for copying.
    expect(
      screen.getAllByRole("button", { name: "Copy invite link" }),
    ).toHaveLength(again.length);

    fireEvent.click(again[0]);

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringMatching(/new link.*old link/),
        }),
      ),
    );
  });

  it("Send all unsent tries each invitation once, though every send fails", async () => {
    const answerOther = fetchMock.getMockImplementation()!;
    let posts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.endsWith("/send-unsent")) return answerOther(url);
      posts += 1;
      if (posts > 10) throw new Error("still posting");
      return json({
        reissued: 2,
        newLinks: 0,
        sent: 0,
        notSent: 2,
        ownerOnly: 0,
        remaining: 3,
        sendingStop: null,
        dailyLimit: null,
      });
    });
    renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Send all unsent (2)" }),
    );

    // Five were unsent at the start: two a request.
    await waitFor(() => expect(posts).toBeGreaterThanOrEqual(3));
    await screen.findByRole("button", { name: "Send all unsent (2)" });
    expect(posts).toBe(3);
  });

  it("Send all unsent reports what went before the daily limit refused the rest", async () => {
    const answerOther = fetchMock.getMockImplementation()!;
    const freesAt = "2026-12-23T09:00:00.000Z";
    let posts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.endsWith("/send-unsent")) return answerOther(url);
      posts += 1;
      if (posts > 1) {
        return {
          ok: false,
          status: 429,
          json: async () => ({
            error: "Daily limit reached.",
            code: "INVITE_EMAIL_DAILY_LIMIT",
            freesAt,
          }),
        };
      }
      return json({
        reissued: 2,
        newLinks: 0,
        sent: 2,
        notSent: 0,
        ownerOnly: 0,
        remaining: 3,
        sendingStop: null,
        dailyLimit: null,
      });
    });
    renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Send all unsent (2)" }),
    );

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringContaining(
            `2 sent; daily limit reached until ${new Date(freesAt).toLocaleString()}`,
          ),
        }),
      ),
    );
    expect(posts).toBe(2);
  });

  it("Send all unsent names the count and posts to send-unsent", async () => {
    renderPanel();

    fireEvent.click(
      await screen.findByRole("button", { name: "Send all unsent (2)" }),
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/organizations/org-1/invitations/send-unsent",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });
});
