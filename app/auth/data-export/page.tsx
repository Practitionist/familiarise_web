import type { Metadata } from "next";

import { DownloadData } from "./DownloadData";

export const metadata: Metadata = {
  title: "Download your data",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened from the email support sends; only its button spends the link. */
export default function DownloadDataPage() {
  return <DownloadData />;
}
