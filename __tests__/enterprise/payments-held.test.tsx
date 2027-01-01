/** What the billing page says while the organisation's bank holds or has taken back what it paid us. */
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { PaymentsHeld } from "@/app/dashboard/organization/[orgId]/billing/PaymentsHeld";

const show = (over: Partial<Parameters<typeof PaymentsHeld>[0]>) =>
  render(
    <PaymentsHeld
      walletFrozen={false}
      dunningSuspended={false}
      walletHeldPaise={0}
      walletPracticePaise={0}
      disputePause={null}
      fundingSource="WALLET"
      help="Write to us"
      {...over}
    />,
  );

it.each([
  [
    { walletPaise: 3_500_000, invoiceNumbers: [], awaitingAmount: false },
    "To start them again, add ₹35,000 to your wallet.",
  ],
  [
    { walletPaise: 0, invoiceNumbers: ["INV-7"], awaitingAmount: false },
    "To start them again, pay invoice INV-7.",
  ],
  [
    {
      walletPaise: 100_000,
      invoiceNumbers: ["INV-7", "INV-9"],
      awaitingAmount: true,
    },
    "To start them again, add ₹1,000 to your wallet and pay invoices INV-7, INV-9. Your bank also closed another dispute and hasn’t told us yet how much it took back.",
  ],
])("says new bookings are paused and what starts them again", (owed, way) => {
  const { container } = show({ disputePause: owed });
  expect(container).toHaveTextContent(
    `Your bank took back money you had paid us, so new bookings are paused. ${way} Sessions already booked still happen.`,
  );
});

it("asks an organisation without a wallet for a bank transfer, and shows how to reach us", () => {
  const owed = { invoiceNumbers: ["INV-7"], awaitingAmount: false };
  const { container } = show({
    fundingSource: "INVOICE",
    disputePause: { ...owed, walletPaise: 3_500_000 },
  });
  expect(container).toHaveTextContent(
    "Your bank took back money you had paid us, so new bookings are paused. To start them again, send us ₹35,000 by bank transfer and pay invoice INV-7. Ask us where to send it. Sessions already booked still happen.Write to us",
  );
  expect(container).not.toHaveTextContent("to your wallet");
});

it("names no amount while the bank has not given one", () => {
  const { container } = show({
    disputePause: { walletPaise: 0, invoiceNumbers: [], awaitingAmount: true },
  });
  expect(container).toHaveTextContent(
    "Your bank closed a dispute about a payment and hasn’t told us yet how much it took back, so new bookings are paused. They start again by themselves if it took nothing, or once you’ve paid what it took. Sessions already booked still happen.",
  );
});

it("says what a dispute still open holds in the wallet, and nothing when none does", () => {
  const { container, unmount } = show({ walletHeldPaise: 1_500_000 });
  expect(container).toHaveTextContent("₹15,000 in your wallet is on hold.");
  unmount();
  show({});
  expect(screen.queryByText(/on hold/)).toBeNull();
});

it("says what of the wallet is practice money, and that money added now can be spent", () => {
  const { container } = show({ walletPracticePaise: 600_000 });
  expect(container).toHaveTextContent(
    "₹6,000 in your wallet is practice money. It was added before our payments went live, so it can’t pay for a booking. Money you add now can.",
  );
});
