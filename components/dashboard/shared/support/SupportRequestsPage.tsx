"use client";

import { Sparkles } from "lucide-react";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { SupportHub } from "./SupportHub";
import { Button } from "@/components/ui/button";
import { PlatformSupportSheet } from "@/components/support/PlatformSupportSheet";
import { caseKeyOf } from "@/lib/support/case-key";

export interface SupportRequestsPageProps {
  /** `/dashboard/<tree>/<id>` — the page lives at `<basePath>/support`. */
  basePath: string;
}

/** A single personal inbox; evidence, reporting and feedback have separate pages. */
export function SupportRequestsPage({
  basePath,
}: Readonly<SupportRequestsPageProps>) {
  return (
    <>
      <PageHeader
        title="Your support cases"
        headingLevel={2}
        description="Track conversations with the Familiarise team about an appointment or your account."
      />
      <SupportHub
        requestsBase={`${basePath}/support/requests`}
        appointmentsHref={`${basePath}/appointments`}
        extraAction={
          <PlatformSupportSheet
            requestHref={(id) =>
              `/dashboard/support/${caseKeyOf({ kind: "case", id })}`
            }
            trigger={
              <Button variant="ghost">
                <Sparkles className="mr-2 h-4 w-4" aria-hidden />
                Get quick answers
              </Button>
            }
          />
        }
      />
    </>
  );
}
