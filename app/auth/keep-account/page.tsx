import type { Metadata } from "next";

import { KeepAccountByLink } from "./KeepAccountByLink";

export const metadata: Metadata = {
  title: "Keep your account",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened from the email about an erasure request support opened; only its button stops the request. */
export default function KeepAccountPage() {
  return <KeepAccountByLink what="account" />;
}
