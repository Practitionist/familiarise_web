"use client";

import { captureClientException } from "@/lib/observability/client-capture";
import { useEffect } from "react";
import Link from "next/link";

import { Shell } from "@/components/marketing/Shell";
import { PALETTES } from "@/components/marketing/palettes";
import { HEADING, LEAD, WRAP } from "@/components/marketing/Section";
import { PRIMARY, TEXT_LINK } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

/**
 * Segment error boundary for the expert detail page. Since #1119 the known
 * cross-region transient (#932) is NO LONGER swallowed upstream — degrading gave
 * a 200 that Netlify wrote into the durable cache and replayed to everyone — so
 * this boundary is exactly where a pooler timeout now lands. Give the visitor a
 * retry rather than falling through to the global crash page.
 */
export default function ExpertProfileError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  // A server render error already reached Sentry through onRequestError
  // (instrumentation.ts) and arrives here carrying its digest. Capturing it again
  // would file a second issue for every one of those — and since #1119 that is now
  // the common path, not the rare one. Only report errors that originated on the
  // client, which have no digest.
  useEffect(() => {
    if (!error.digest) captureClientException(error);
  }, [error]);

  return (
    <Shell palette={PALETTES.wine}>
      <div className={cn(WRAP, "min-h-[70vh] pt-3")}>
        <Link href="/explore/experts" className={TEXT_LINK}>
          ← Back to Experts
        </Link>
        <div className="py-16">
          <h1 className={HEADING}>Something went wrong</h1>
          <p className={cn(LEAD, "mt-4")}>
            We hit an unexpected error loading this profile. Please try again.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            className={cn(PRIMARY, "mt-6")}
          >
            Try again
          </button>
        </div>
      </div>
    </Shell>
  );
}
