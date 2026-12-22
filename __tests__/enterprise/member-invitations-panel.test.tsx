import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Desktop layout: the modal and the table render as dialog and table.
jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
jest.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ role: "OWNER", canSponsor: false, canHost: true }),
  useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
}));
jest.mock(
  "@/app/dashboard/organization/[orgId]/members/AddPeopleDialog",
  () => ({
    AddPeopleDialog: () => null,
  }),
);

import { MemberInvitationsPanel } from "@/app/dashboard/organization/[orgId]/members/MemberInvitationsPanel";
import type { InvitationRow } from "@/schemas/organizations";

const fetchMock = jest.fn();
const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
});
const invitation = (
  id: string,
  emailDelivery: InvitationRow["emailDelivery"],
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
});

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
        sendingStop: null,
      });
    }
    return json({
      reissued: 2,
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

  it("Send all unsent tries each invitation once, though every send fails", async () => {
    const answerOther = fetchMock.getMockImplementation()!;
    let posts = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.endsWith("/send-unsent")) return answerOther(url);
      posts += 1;
      if (posts > 10) throw new Error("still posting");
      return json({
        reissued: 2,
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
