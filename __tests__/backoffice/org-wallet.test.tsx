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
  refusal,
  renderConsole,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { OPEN_TRY_NOTE } from "@/components/dashboard/backoffice/money/once-key";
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

  const taking = async () => {
    fireEvent.click((await dialog()).getByLabelText(/Take money out/));
    type("How much (₹)", "9000");
    type("Why", "given twice by mistake");
  };
  const bodies = () => sent().map((r) => r.body);

  it("whose answer was lost stays the one to finish, through a later refusal, a lower balance and a new dialog", async () => {
    let tries = 0;
    serve({
      [`POST ${DOOR}`]: () => {
        tries += 1;
        if (tries === 1) throw new TypeError("network");
        // Said before the door looks for the key, so the first try is still open.
        if (tries === 2) return refusal("RATE_LIMITED", "Wait a moment.", 429);
        return { balanceAfterPaise: 300_000 };
      },
    });
    const page = renderConsole(<OrgWallet org={org()} />);
    press("Correct it");
    await taking();
    await confirm("Take ₹9,000");
    expect(await screen.findByText(OPEN_TRY_NOTE)).toBeInTheDocument();
    page.unmount();

    // It did land: less is left than it takes, and it can still be finished.
    renderConsole(<OrgWallet org={org({}, { walletBalancePaise: 300_000 })} />);
    press("Correct it");
    const shown = await dialog();
    expect(shown.getByText(OPEN_TRY_NOTE)).toBeInTheDocument();
    expect(shown.queryByLabelText("How much (₹)")).toBeNull();
    await confirm("Take ₹9,000");
    expect(await screen.findByText("Wait a moment.")).toBeInTheDocument();
    await confirm("Take ₹9,000");
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(bodies()).toEqual([bodies()[0], bodies()[0], bodies()[0]]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    press("Correct it");
    expect((await dialog()).getByLabelText("How much (₹)")).toHaveValue("");
  });

  it.each([
    ["the first try is refused", 0],
    ["the door says it never landed", 1],
  ])("starts afresh when %s", async (_why, lost) => {
    let tries = 0;
    await open(() => {
      tries += 1;
      if (tries <= lost) throw new TypeError("network");
      return refusal("WALLET_INSUFFICIENT_FUNDS", "It holds less than that.");
    });
    await taking();
    for (let i = 0; i <= lost; i += 1) await confirm("Take ₹9,000");
    expect(
      await screen.findByText("It holds less than that."),
    ).toBeInTheDocument();
    type("Why", "given twice by mistake");
    await confirm("Take ₹9,000");
    await waitFor(() => expect(sent()).toHaveLength(lost + 2));
    const keys = bodies().map((body) => body.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(keys.at(-1)).not.toBe(keys[0]);
  });

  it("on a frozen wallet says it doesn't fix the mismatch", async () => {
    const shown = await open({}, { walletFrozen: true });
    expect(shown.getByText(/it doesn’t fix that/)).toBeInTheDocument();
  });
});
