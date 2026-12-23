/**
 * The Remove-member dialog when an expert still hosts sessions: it lists each
 * booking with its link, and not even an Owner can confirm. The bodies are the
 * obligations route's and the removal's own, in the shape both share.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { timezone: "UTC" } } }),
}));

import type { MemberRow } from "@/schemas/organizations";
import type { HostedSession } from "@/lib/enterprise/removal-obligations";
import { RemoveMemberDialog } from "@/app/dashboard/organization/[orgId]/members/RemoveMemberDialog";

const SESSIONS: HostedSession[] = [
  {
    appointmentId: "appt-1",
    kind: "CONSULTATION",
    title: "Career consultation",
    startsAt: "2027-01-04T05:30:00.000Z",
  },
  {
    appointmentId: "appt-2",
    kind: "TRIAL",
    title: "Mentorship trial",
    startsAt: null,
  },
];

const member = {
  id: "m-1",
  user: { id: "u-1", name: "Asha", email: "asha@example.com", image: null },
} as unknown as MemberRow;

const answer = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  headers: new Headers({ "content-type": "application/json" }),
  json: async () => body,
  text: async () => JSON.stringify(body),
});
const fetchMock = vi.fn();

function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RemoveMemberDialog
        orgId="org-1"
        member={member}
        canForce
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  window.matchMedia = vi.fn(function () {
    return {
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
});

it("lists the bookings, links each to the page that cancels it, a trial included, and offers no way past them", async () => {
  fetchMock.mockResolvedValue(answer(200, { items: [], sessions: SESSIONS }));
  open();

  await screen.findByRole("link", { name: "Career consultation" });
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual([
    "/dashboard/organization/org-1/appointments/appt-1",
    "/dashboard/organization/org-1/appointments/appt-2",
  ]);
  expect(screen.queryByText(/support team/)).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Remove member" })
      .disabled,
  ).toBe(true);
});

it("shows the bookings a refusal names when one was made after the check", async () => {
  fetchMock
    .mockResolvedValueOnce(answer(200, { items: [], sessions: [] }))
    .mockResolvedValueOnce(
      answer(409, {
        error: "This expert still hosts sessions.",
        code: "EXPERT_HOSTS_SESSIONS",
        sessions: SESSIONS,
      }),
    );
  open();
  const confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Remove member",
  });
  await waitFor(() => expect(confirm.disabled).toBe(false));
  fireEvent.click(confirm);

  await screen.findByRole("link", { name: "Career consultation" });
  expect(confirm.disabled).toBe(true);
});
