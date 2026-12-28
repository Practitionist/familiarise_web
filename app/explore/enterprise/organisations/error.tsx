"use client";

import { useRouter } from "next/navigation";
import { startTransition, useEffect } from "react";

import { LoadFailed } from "@/components/explore/LoadFailed";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { captureClientException } from "@/lib/observability/client-capture";
import { cn } from "@/utils/tailwind";

export default function OrganisationsError({
  error,
  reset,
}: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  const router = useRouter();
  useEffect(() => {
    captureClientException(error);
  }, [error]);

  return (
    <Shell palette={PALETTES.pine}>
      <div className={cn(WRAP, "py-10")}>
        <LoadFailed
          title="We couldn’t load this page"
          onRetry={() =>
            // The server has to read again, or the same failure is shown.
            startTransition(() => {
              router.refresh();
              reset();
            })
          }
        />
      </div>
    </Shell>
  );
}
