import type { ReactNode } from "react";

import { Note } from "@/components/dashboard/form/parts";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import type { BillingSummary } from "./billing-api";

const inr = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** What starts bookings again after the bank took money back: the wallet debt, the invoices, or both. */
function howToPay(owed: NonNullable<BillingSummary["disputedOwed"]>): string {
  const steps: string[] = [];
  if (owed.walletPaise > 0) {
    steps.push(`add ${inr(owed.walletPaise)} to your wallet`);
  }
  if (owed.invoiceNumbers.length > 0) {
    steps.push(
      `pay ${owed.invoiceNumbers.length === 1 ? "invoice" : "invoices"} ${owed.invoiceNumbers.join(", ")}`,
    );
  }
  return `To start them again, ${steps.join(" and ")}.`;
}

/** What stops bookings on the organisation's money right now, and what starts them again. */
export function PaymentsHeld({
  walletFrozen,
  dunningSuspended,
  walletHeldPaise,
  disputedOwed,
  help,
}: Readonly<{
  walletFrozen: boolean;
  dunningSuspended: boolean;
  walletHeldPaise: number;
  disputedOwed: BillingSummary["disputedOwed"];
  /** A way to reach us: only we can finish a balance check. */
  help: ReactNode;
}>) {
  return (
    <>
      {walletFrozen && (
        <Note action={help}>
          <strong className="font-semibold">
            We’re checking your wallet balance.
          </strong>{" "}
          Members can’t book from the wallet until we’ve finished.
        </Note>
      )}
      {dunningSuspended && (
        <Note tone="error">
          <strong className="font-semibold">
            Bookings on programs are paused.
          </strong>{" "}
          They start again once the late invoice is paid.
        </Note>
      )}
      {disputedOwed && (
        <Note tone="error">
          <strong className="font-semibold">
            Your bank took back money you had paid us, so new bookings are
            paused.
          </strong>{" "}
          {howToPay(disputedOwed)} Sessions already booked still happen.
        </Note>
      )}
      {walletHeldPaise > 0 && (
        <Note action={help}>
          <strong className="font-semibold">
            {inr(walletHeldPaise)} in your wallet is on hold.
          </strong>{" "}
          Someone told your bank a top-up was wrong. You can use it again if the
          bank decides for us.
        </Note>
      )}
    </>
  );
}
