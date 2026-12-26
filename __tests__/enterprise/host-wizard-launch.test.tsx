/**
 * A new organisation is pending, so it cannot hold a rate card yet: the host
 * wizard posts none, says when the split can be set, and still sends the invitations,
 * a member as an expert since an organisation that only hosts takes no learner.
 */
import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ReviewStep } from "@/components/organization/create-wizard/ReviewStep";
import { CreateInvitationPayloadSchema } from "@/schemas/organizations";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const fetchMock = vi.fn(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/organizations") {
      return json(201, {
        organization: { id: "org-1", name: "Host", slug: "host" },
      });
    }
    // The rate-card route answers a pending organisation this way.
    if (url.endsWith("/rate-cards")) {
      return json(409, { error: "ORG_NOT_VERIFIED" });
    }
    const sent = CreateInvitationPayloadSchema.parse(
      JSON.parse(String(init?.body)),
    );
    return json(201, {
      invitation: {
        id: "inv-1",
        token: "t",
        email: sent.email,
        role: sent.role,
        persona: sent.persona,
        status: "PENDING",
        expiresAt: "2027-01-01T00:00:00.000Z",
        createdAt: "2026-12-01T00:00:00.000Z",
        inviterId: null,
        emailDelivery: "sending",
      },
      emailDelivery: "sending",
    });
  },
);

afterEach(() => vi.unstubAllGlobals());

it("launches a host organisation and sends its invitations", async () => {
  vi.stubGlobal("fetch", fetchMock);
  render(
    <ReviewStep
      hostOrgsEnabled
      onNext={() => {}}
      onBack={() => {}}
      initialData={{
        name: "Host",
        billingEmail: "billing@host.test",
        canSponsor: false,
        canHost: true,
        directoryType: "CONSULTING_AGENCY",
        platformBps: 1000,
        orgBps: 500,
        expertBps: 8500,
        inviteEmails: ["expert@host.test"],
        inviteRole: "MEMBER",
      }}
    />,
  );
  expect(
    screen.getByText(/once a platform admin approves your organisation/),
  ).toBeInTheDocument();
  expect(screen.getByText("Coaching academy")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Create organisation" }));

  await waitFor(() => expect(push).toHaveBeenCalled(), { timeout: 4_000 });
  expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
    "/api/organizations",
    "/api/organizations/org-1/invitations",
  ]);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
    directoryType: "CONSULTING_AGENCY",
  });
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
    role: "MEMBER",
    persona: "EXPERT",
  });
});

it("shows the role invitees were given, as chosen", () => {
  render(
    <ReviewStep
      hostOrgsEnabled={false}
      onNext={() => {}}
      onBack={() => {}}
      initialData={{
        name: "School",
        billingEmail: "accounts@school.test",
        inviteEmails: ["neha@school.test"],
        inviteRole: "MEMBER",
      }}
    />,
  );
  expect(screen.getByText("Learner")).toBeInTheDocument();
  expect(screen.queryByText(/^Member$/)).toBeNull();
});
