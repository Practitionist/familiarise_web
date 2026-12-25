import Link from "next/link";

import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import type { NeedsYouSummary } from "@/lib/data/needs-you";

/**
 * Requests waiting in the expert's other dashboards: counts and links only, the
 * work stays where it is owned. Personal requests are a row of the page's own list.
 */
export function NeedsYouCard({
  summary,
}: Readonly<{ summary: NeedsYouSummary }>) {
  const contexts = summary.contexts.filter((c) => c.organizationId !== null);
  if (contexts.length === 0) return null;

  return (
    <Panel title="Waiting in your organisations">
      <PanelRows>
        {contexts.map((context) => (
          <PanelRow
            key={context.organizationId}
            title={context.label}
            detail={`${context.pendingRequests} ${context.pendingRequests === 1 ? "request" : "requests"} to answer`}
            actions={
              <Button asChild variant="outline" className="min-h-10">
                <Link href={context.href} aria-label={`Open ${context.label}`}>
                  Open
                </Link>
              </Button>
            }
          />
        ))}
      </PanelRows>
    </Panel>
  );
}
