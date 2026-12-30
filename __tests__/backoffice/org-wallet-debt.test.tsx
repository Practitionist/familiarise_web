/**
 * What an organisation owes for a top-up its bank took back, on its page: an admin records the bank transfer that
 * paid it, never more than is owed, and sends what the door takes. Staff only read it.
 */
import { expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  refresh,
  refusal,
  renderConsole,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { OrgWalletDebt } from "@/components/dashboard/backoffice/organizations/OrgWalletDebt";
import { POST as recordRepayment } from "@/app/api/admin/billing-accounts/[billingAccountId]/debt-repayments/route";
import type { OrgDetail } from "@/lib/backoffice/org-detail";

const DOOR = "/api/admin/billing-accounts/ba-1/debt-repayments";
const org = (walletDebtPaise: number) =>
  ({
    id: "org-1",
    name: "Acme Learning",
    walletDebtPaise,
    billingAccount: { id: "ba-1", fundingSource: "INVOICE" },
  }) as OrgDetail;

async function open(answer: unknown) {
  serve({ [`POST ${DOOR}`]: answer });
  renderConsole(<OrgWalletDebt org={org(3_500_000)} />);
  press("Record a bank transfer");
  return dialog();
}
function fill(rupees: string) {
  type("Amount received (₹)", rupees);
  type("Bank reference (UTR)", "HDFC123456789");
  type("Date it arrived", "2026-12-14");
  type("Why", "seen on our bank statement");
}

it("is not there when nothing is owed, and staff can only read it", () => {
  const { container, unmount } = renderConsole(<OrgWalletDebt org={org(0)} />);
  expect(container).toBeEmptyDOMElement();
  unmount();
  renderConsole(<OrgWalletDebt org={org(3_500_000)} />, { role: "STAFF" });
  expect(screen.getByText("₹35,000")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});

it("sends the transfer with the typed word, says nothing is owed, and reads the page again", async () => {
  const shown = await open({ owedAfterPaise: 0 });
  fill("35000");
  expect(shown.getByText("They owe afterwards")).toBeInTheDocument();
  expect(shown.getByRole("button", { name: "Record ₹35,000" })).toBeDisabled();
  type(/to confirm/, "APPROVE");
  await confirm("Record ₹35,000");
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      title: "Recorded. They owe nothing more for it",
    }),
  );
  expect(bodyOf(recordRepayment).parse(sent()[0].body)).toEqual({
    amountPaise: 3_500_000,
    bankReference: "HDFC123456789",
    receivedOn: "2026-12-14",
    reason: "seen on our bank statement",
    confirm: "APPROVE",
  });
  expect(refresh).toHaveBeenCalled();
});

it("takes no more than is owed, asks no word below ₹10,000, and shows a refusal", async () => {
  const shown = await open(
    refusal("REFERENCE_REUSED", "This bank reference is already recorded."),
  );
  fill("35000.01");
  expect(
    shown.getByText("Enter rupees above zero, at most ₹35,000."),
  ).toBeInTheDocument();
  expect(shown.getByRole("button", { name: "Record it" })).toBeDisabled();
  type("Amount received (₹)", "9000");
  await confirm("Record ₹9,000");
  expect(
    await screen.findByText("This bank reference is already recorded."),
  ).toBeInTheDocument();
  expect(sent()[0].body).not.toHaveProperty("confirm");
});
