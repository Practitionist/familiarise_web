/**
 * An organisation's wallet on its page: what is in it, and an admin's correction of it: the balance it leaves is shown
 * first, it never goes below zero, and a lost answer is never sent as a second correction.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  refresh,
  renderConsole,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { OrgWallet } from "@/components/dashboard/backoffice/organizations/OrgWallet";
import { POST as correctWallet } from "@/app/api/admin/billing-accounts/[billingAccountId]/wallet-adjustment/route";
import type { OrgDetail } from "@/lib/backoffice/org-detail";

const DOOR = "/api/admin/billing-accounts/ba-1/wallet-adjustment";
const org = (over: object = {}, account: object | null = {}) =>
  ({
    id: "org-1",
    name: "Acme Learning",
    walletFrozen: false,
    billingAccount: account && {
      id: "ba-1",
      fundingSource: "WALLET",
      currency: "INR",
      walletBalancePaise: 1_200_000,
      creditLimitPaise: null,
      ...account,
    },
    ...over,
  }) as OrgDetail;

async function open(answer: unknown = {}, over: object = {}) {
  serve({ [`POST ${DOOR}`]: answer });
  renderConsole(<OrgWallet org={org(over)} />);
  press("Correct it");
  return dialog();
}

it("shows what is in it, and offers staff no correction", () => {
  renderConsole(<OrgWallet org={org()} />, { role: "STAFF" });
  expect(screen.getByText("₹12,000")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Correct it" })).toBeNull();
});

it("is not there for an organisation without a wallet", () => {
  const { container } = renderConsole(
    <OrgWallet
      org={org({}, { fundingSource: "INVOICE", walletBalancePaise: null })}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

describe("a correction", () => {
  it("adds money with the balance it leaves, a reason, and says what is in it after", async () => {
    const shown = await open({ balanceAfterPaise: 1_250_050 });
    type("How much (₹)", "500.50");
    expect(shown.getByText("₹12,500.50")).toBeInTheDocument();
    expect(shown.getByRole("button", { name: "Add ₹500.50" })).toBeDisabled();
    type("Why", "a top-up was missed");
    await confirm("Add ₹500.50");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "Wallet corrected. ₹12,500.50 is in it now",
      }),
    );
    expect(bodyOf(correctWallet).parse(sent()[0].body)).toEqual({
      amountPaise: 50_050,
      idempotencyKey: expect.any(String),
      reason: "a top-up was missed",
    });
    expect(refresh).toHaveBeenCalled();
  });

  it("takes money out, never more than is in it, and from ₹10,000 asks for APPROVE", async () => {
    const shown = await open();
    fireEvent.click(shown.getByLabelText(/Take money out/));
    type("Why", "given twice by mistake");
    type("How much (₹)", "12000.01");
    expect(
      shown.getByText("There is ₹12,000 in it, and it can’t go below zero."),
    ).toBeInTheDocument();
    expect(shown.getByRole("button", { name: "Correct it" })).toBeDisabled();
    type("How much (₹)", "12000");
    expect(shown.getByRole("button", { name: "Take ₹12,000" })).toBeDisabled();
    type(/to confirm/, "APPROVE");
    await confirm("Take ₹12,000");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0].body.amountPaise).toBe(-1_200_000);
  });

  it("carries the same key when an answer was lost, so it is done once", async () => {
    let tries = 0;
    await open(() => {
      if (tries++ === 0) throw new TypeError("network");
      return { balanceAfterPaise: 1_250_000 };
    });
    type("How much (₹)", "500");
    type("Why", "a top-up was missed");
    await confirm("Add ₹500");
    expect(
      await screen.findByText(/can’t tell if that went through/),
    ).toBeInTheDocument();
    await confirm("Add ₹500");
    await waitFor(() => expect(sent()).toHaveLength(2));
    const [first, second] = sent().map((r) => r.body.idempotencyKey);
    expect(second).toBe(first);
  });

  it("on a frozen wallet says it doesn't fix the mismatch", async () => {
    const shown = await open({}, { walletFrozen: true });
    expect(shown.getByText(/it doesn’t fix that/)).toBeInTheDocument();
  });
});
