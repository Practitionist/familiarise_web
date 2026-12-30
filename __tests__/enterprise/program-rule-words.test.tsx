/**
 * @vitest-environment jsdom
 *
 * A programme's limit counts only what the organisation pays, so the rules form promises no invoice and no stop
 * for members who pay for themselves.
 */
import { expect, it, vi } from "vitest";
import type { FundingSource, OverageBehavior } from "@prisma/client";
import { render, screen } from "@testing-library/react";

import { emptyForm } from "@/app/dashboard/organization/[orgId]/programs/program-form";
import { RuleFields } from "@/app/dashboard/organization/[orgId]/programs/RuleFields";

const show = (funding: FundingSource, over: OverageBehavior) =>
  render(
    <RuleFields
      form={{ ...emptyForm(), sessions: "4", over }}
      onChange={vi.fn()}
      funding={funding}
    />,
  );

it.each(["BLOCK", "CHARGE_ORG", "CHARGE_MEMBER"] as const)(
  "says the limit does not apply when members pay (%s)",
  (over) => {
    show("PERSONAL", over);
    screen.getByText(
      "Members pay for their own bookings, so this limit doesn’t apply to them.",
    );
    screen.getByText("Only for bookings you pay for.");
    expect(screen.queryByText(/invoice/)).toBeNull();
  },
);

it("keeps the rule for an organisation that pays", () => {
  show("INVOICE", "CHARGE_ORG");
  screen.getByText("It’s added to your invoice.");
  expect(screen.queryByText(/doesn’t apply/)).toBeNull();
});
