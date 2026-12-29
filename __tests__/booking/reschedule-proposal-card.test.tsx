/**
 * Who may take an open move back from its card: a member on the side their
 * organisation moved may keep their time, unless their membership is suspended.
 */

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u-buyer" } } }),
}));

import { RescheduleProposalCard } from "@/components/appointments/detail/RescheduleProposalCard";

type CardProps = Parameters<typeof RescheduleProposalCard>[0];

/** The sponsor's admin moved the learner's booking; the withdraw route takes it back from the learner too. */
const sponsorMove: CardProps["proposal"] = {
  id: "rr-1",
  status: "PENDING_REVIEW",
  initiatedById: "u-sponsor",
  initiatorRole: "LEARNER",
  proposedTimes: [],
  reason: null,
  expiresAt: new Date("2030-01-01T00:00:00Z"),
  viewerMayWithdraw: true,
};

const show = (readOnly: boolean) =>
  render(
    <RescheduleProposalCard
      proposal={sponsorMove}
      role="learner"
      answers={[]}
      control={
        { busy: false, answer: vi.fn() } as unknown as CardProps["control"]
      }
      readOnly={readOnly}
    />,
  );

describe("the open move's card, for a member whose organisation moved the booking", () => {
  it("offers to keep the original time", () => {
    show(false);
    expect(screen.getByRole("button", { name: "Keep my time" })).toBeEnabled();
  });

  it("offers a suspended member no answer, and says who can give one", () => {
    show(true);
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      screen.getByText(/only your organisation can answer this request/),
    ).toBeInTheDocument();
  });
});
