/**
 * What the organisation's people pages say is true for whoever reads it: session times name
 * their zone, an invitation is called sent only by a surface that knows it was, a date reads the same on the server and in the browser, and the consent step
 * does not claim how the member joined.
 */
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({ timezone: null as string | null }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  useSession: () => ({
    data: { user: { id: "u-1", role: "USER", timezone: viewer.timezone } },
  }),
}));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/members",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({
    role: "OWNER",
    persona: null,
    can: () => true,
    canSponsor: true,
    canHost: true,
  }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));

import { JoinConsentGate } from "@/app/dashboard/organization/[orgId]/JoinConsentGate";
import { HostedSessionsList } from "@/app/dashboard/organization/[orgId]/members/HostedSessionsList";
import { AddPeopleDialog } from "@/app/dashboard/organization/[orgId]/members/AddPeopleDialog";
import { MemberDrawer } from "@/app/dashboard/organization/[orgId]/members/MemberDrawer";

const show = (page: ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      {page}
    </QueryClientProvider>,
  );
const sessions = [
  {
    appointmentId: "appt-1",
    kind: "WEBINAR" as const,
    title: "Reading a balance sheet",
    startsAt: "2027-01-04T20:30:00.000Z",
  },
];

beforeEach(() => {
  viewer.timezone = null;
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

it("a hosted session's time is in the reader's own zone, and names the zone when it is not theirs", () => {
  viewer.timezone = "Asia/Kolkata";
  const { unmount } = show(
    <HostedSessionsList orgId="org-1" sessions={sessions} />,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Tue 5 Jan 2027, 2:00 AM",
  );
  unmount();

  viewer.timezone = null;
  show(<HostedSessionsList orgId="org-1" sessions={sessions} />);
  expect(screen.getByRole("alert").textContent).toContain(
    "Mon 4 Jan 2027, 8:30 PM UTC",
  );
});

it("the consent step names the organisation and no company sign-in", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ data: [] }));
  show(<JoinConsentGate orgId="org-1" orgName="LearnPro" />);

  const step = await screen.findByRole("alertdialog");
  expect(step.textContent).toContain("You are now a member of LearnPro.");
  expect(step.textContent).not.toContain("company sign-in");
  expect(screen.getByRole("button", { name: "Leave LearnPro" })).toBeTruthy();
});

it.each([
  ["withdrew before joining", "2026-12-01T00:00:00.000Z", true],
  ["withdrew after joining", "2027-01-02T00:00:00.000Z", false],
  ["agreed", null, false],
])("the consent step for a member who %s", async (_who, withdrawnAt, asked) => {
  const answer = vi.fn(async () =>
    Response.json({
      data: [{ purposeCodes: ["PRIMARY_PROCESSING"], withdrawnAt }],
      joinedAt: "2027-01-01T00:00:00.000Z",
    }),
  );
  vi.stubGlobal("fetch", answer);
  show(<JoinConsentGate orgId="org-1" orgName="LearnPro" />);

  if (asked) {
    await screen.findByRole("alertdialog");
    return;
  }
  await vi.waitFor(() => expect(answer).toHaveBeenCalled());
  // Long enough for the answer to reach the page.
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("a member's joined date reads in one format and zone whatever the browser's locale", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      membership: {
        id: "m-1",
        role: "MEMBER",
        persona: "LEARNER",
        status: "ACTIVE",
        createdAt: "2027-01-04T20:30:00.000Z",
        user: { id: "u-2", name: "Asha", email: "a@x.test", image: null },
      },
    }),
  );
  viewer.timezone = "Asia/Kolkata";
  show(<MemberDrawer orgId="org-1" memberId="m-1" onClose={() => undefined} />);

  expect((await screen.findAllByText("5 Jan 2027")).length).toBeGreaterThan(0);
});

it.each([
  ["sending", "Invitation created", /The list under Invitations shows/],
  ["daily_limit", "Invitation created; email not sent", /daily limit/],
])(
  "adding a person whose email is %s claims no delivery",
  async (emailDelivery, title, description) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        invitation: {
          id: "inv-1",
          token: "tok",
          email: "a@x.test",
          role: "MEMBER",
          persona: "LEARNER",
          status: "PENDING",
          expiresAt: "2027-01-05T00:00:00.000Z",
          createdAt: "2026-12-21T00:00:00.000Z",
          inviterId: "u-1",
        },
        emailDelivery,
      }),
    );
    show(<AddPeopleDialog orgId="org-1" canSponsor canHost />);
    fireEvent.click(screen.getByRole("button", { name: "Invite people" }));
    fireEvent.change(screen.getByLabelText("Email addresses"), {
      target: { value: "a@x.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title,
        description: expect.stringMatching(description),
      }),
    );
  },
);
