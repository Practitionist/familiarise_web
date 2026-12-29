"use client";

import { DeleteAccountDialog } from "@/components/dashboard/account/DeleteAccountDialog";
import { INLINE_LINK } from "./parts";

/** The way out for someone who does not want to finish onboarding. */
export function DeleteUnfinishedAccount() {
  return (
    <DeleteAccountDialog
      trigger={
        <button type="button" className={INLINE_LINK}>
          Delete my account
        </button>
      }
      title="Delete your account?"
      description="We close your account, sign you out everywhere and erase your personal details, including the answers saved here. This cannot be undone."
    />
  );
}
