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
      disputedOwed={null}
      help="Write to us"
      {...over}
    />,
  );

it.each([
  [
    { walletPaise: 3_500_000, invoiceNumbers: [] },
    "To start them again, add ₹35,000 to your wallet.",
  ],
  [
    { walletPaise: 0, invoiceNumbers: ["INV-7"] },
    "To start them again, pay invoice INV-7.",
  ],
  [
    { walletPaise: 100_000, invoiceNumbers: ["INV-7", "INV-9"] },
    "To start them again, add ₹1,000 to your wallet and pay invoices INV-7, INV-9.",
  ],
])("says new bookings are paused and what starts them again", (owed, way) => {
  const { container } = show({ disputedOwed: owed });
  expect(container).toHaveTextContent(
    `Your bank took back money you had paid us, so new bookings are paused. ${way} Sessions already booked still happen.`,
  );
});

it("says what a dispute still open holds in the wallet, and nothing when none does", () => {
  const { container, unmount } = show({ walletHeldPaise: 1_500_000 });
  expect(container).toHaveTextContent("₹15,000 in your wallet is on hold.");
  unmount();
  show({});
  expect(screen.queryByText(/on hold/)).toBeNull();
});
