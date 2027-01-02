import type { Metadata } from "next";

import { KeepAccountByLink } from "../keep-account/KeepAccountByLink";

export const metadata: Metadata = {
  title: "Keep your email address",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened from the email about a move support was asked for; only its button stops the move. */
export default function KeepAddressPage() {
  return <KeepAccountByLink what="address" />;
}
