import type { ReactNode } from "react";

import { Note } from "@/components/dashboard/form/parts";

/** What stops bookings on the organisation's money right now, and what starts them again. */
export function PaymentsHeld({
  walletFrozen,
  dunningSuspended,
  help,
}: Readonly<{
  walletFrozen: boolean;
  dunningSuspended: boolean;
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
    </>
  );
}
