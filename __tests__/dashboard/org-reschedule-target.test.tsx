/**
 * What an organisation's "Reschedule" asks to move: never something the server
 * refuses. A mentorship moves one plan week at a time and nothing moves inside
 * 24 hours.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/identity-header", () => ({ fetchWithIdentity: post }));
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "../../app/dashboard/organization/[orgId]/appointments/AllocateOrgBookingDialog",
  () => ({ AllocateOrgBookingDialog: () => null }),
);

import { orgRescheduleTarget } from "../../lib/appointments/org-reschedule";
import { OrgActorDetail } from "../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgActorDetail";

const HOUR = 3_600_000;
const NOW = new Date("2027-01-04T06:00:00.000Z");
const at = (id: string, hours: number) => ({
  id,
  startsAt: new Date(NOW.getTime() + hours * HOUR),
});
const plan = {
  sessionsPerWeek: 2,
  durationInMonths: 1,
  schedulingPeriodStartsAt: new Date("2027-01-03T18:30:00.000Z"),
  schedulingTimezone: "Asia/Kolkata",
};

describe("orgRescheduleTarget", () => {
  it("moves a consultation whole", () => {
    expect(orgRescheduleTarget([at("a", 48)], null, NOW)).toEqual({
      sessions: [at("a", 48)],
      blockedBecause: null,
    });
  });

  it("names the open request, never an empty schedule, while someone's move is open", () => {
    expect(orgRescheduleTarget([at("a", 48)], null, NOW, true)).toEqual({
      sessions: [],
      blockedBecause:
        "Someone already asked to move this booking. That request has to end first.",
    });
  });

  it("moves a mentorship's earliest week that can still move", () => {
    const target = orgRescheduleTarget(
      [at("soon", 10), at("w1", 72), at("w2", 200)],
      plan,
      NOW,
    );
    expect(target.sessions.map((s) => s.id)).toEqual(["w1"]);
    expect(target.blockedBecause).toBeNull();
  });

  it.each([
    ["a consultation", null],
    ["a mentorship", plan],
  ])("says why %s inside 24 hours cannot move", (_label, on) => {
    expect(orgRescheduleTarget([at("a", 10)], on, NOW)).toEqual({
      sessions: [],
      blockedBecause: "Starts in less than 24 hours, so it can't be moved.",
    });
  });
});

describe("the organisation's Reschedule", () => {
  const show = (target: ReturnType<typeof orgRescheduleTarget>) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgActorDetail
          orgId="org-1"
          orgName="Acme"
          appointmentId="apt-1"
          meta={{
            title: "Interview prep",
            kind: "MENTORSHIP",
            status: "APPROVED",
            expertName: "Expert",
            learnerName: "Learner",
            learnerUserId: "u-1",
            expertProfileId: "ep-1",
            sessionMinutes: 60,
            sessions: [],
          }}
          canCancel={false}
          reschedule={target}
          isMentorship
        />
      </QueryClientProvider>,
    );
  beforeEach(() => {
    post.mockReset().mockResolvedValue(Response.json({}));
  });

  it("names the one week it moves, and sends only those sessions", async () => {
    show({ sessions: [at("w1", 72)], blockedBecause: null });
    fireEvent.click(screen.getByRole("button", { name: "Ask to move it" }));
    expect(
      await screen.findByText(/new times for 1 session, from/),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "The learner travels that week" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask to move it" }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({
      slotIds: ["w1"],
    });
  });

  it("greys it with the reason when nothing can move", () => {
    show({ sessions: [], blockedBecause: "Starts in less than 24 hours." });
    const button = screen.getByRole("button", { name: "Ask to move it" });
    expect(button).toHaveProperty("disabled", true);
    expect(screen.getByText("Starts in less than 24 hours.")).toBeTruthy();
  });
});
